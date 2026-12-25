/**
 * deliverable_append: builds the deliverable one section at a time, with no path to mis-aim and no
 * anchor text to recall (an edit anchor the model misremembers is a block/retry loop).
 *
 * Append is not idempotent: a retry landing between the write and the tool result duplicates a
 * section. The result echo (tail + total size) is what lets the model notice and trim it.
 *
 * First call overwrites an empty file, later calls append. pi's whole-file write is excluded from
 * every sub-agent preset: its payload is the documented failure magnet.
 */
import { existsSync, statSync } from "node:fs";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { flagValue, PANE_FLAGS, paneChunkChars, paneDetailsArtifact } from "../core/pane";

/** The deliverable path this pane was launched with; undefined in a main session. */
export function artifactPath(): string | undefined {
	return flagValue(PANE_FLAGS.artifact)?.trim() || undefined;
}

/** The details report always lives beside result.md. */
export function detailsPath(): string | undefined {
	const target = artifactPath();
	return target ? join(dirname(target), "details.md") : undefined;
}

function pathForTarget(target: "core" | "details"): string {
	const artifact = artifactPath();
	if (!artifact) throw new Error("deliverable_append is only available in a sub-agent pane");
	if (target === "details") {
		const details = paneDetailsArtifact();
		if (!details) throw new Error("details target is only available for verification reports");
		return details;
	}
	return artifact;
}

function requireDetailsFirst(target: "core" | "details", detailsRequired: boolean): void {
	if (target !== "core" || !detailsRequired) return;
	const details = paneDetailsArtifact();
	if (!details || !existsSync(details) || statSync(details).size === 0) {
		throw new Error("core target requires a non-empty details.md first");
	}
}

function tailOf(content: string): string {
	const tail = content.slice(-80).replace(/\s+/g, " ").trim();
	return tail ? `"${tail}"` : "(empty)";
}

/** Call only inside a pane launched with --pi-kit-artifact; inert otherwise. */
export function setupAppendTool(pi: ExtensionAPI): void {
	const artifact = artifactPath();
	if (!artifact) return;
	const chunkMaxChars = paneChunkChars();
	const detailsRequired = Boolean(paneDetailsArtifact());

	pi.registerTool({
		name: "deliverable_append",
		label: "Append to deliverable",
		description: [
			`First call creates the selected file, later calls append at the end.`,
			chunkMaxChars === undefined
				? "By default, write the complete report in one call."
				: `Content is limited to ${chunkMaxChars} characters per call.`,
			"Correcting earlier text: use edit on result.md or details.md.",
		].join(" "),
		parameters: Type.Object({
			target: Type.Optional(
				Type.Union([Type.Literal("core"), Type.Literal("details")], {
					description: "Report file to append: core=result.md, details=details.md. Defaults to core.",
				}),
			),
			content: Type.String({
				description: "The next chunk of the selected report (one section). Never re-send content already in the file.",
			}),
		}),
		async execute(_toolCallId, params) {
			const targetName = params.target ?? "core";
			if (targetName !== "core" && targetName !== "details") {
				throw new Error(`Unknown report target: ${String(targetName)}`);
			}
			const target = pathForTarget(targetName);
			if (targetName === "core") requireDetailsFirst(targetName, detailsRequired);
			const content = params.content;
			return withFileMutationQueue(target, async () => {
				let existed = true;
				try {
					existed = (await stat(target)).size > 0;
				} catch {
					existed = false;
				}
				if (existed) {
					await appendFile(target, content, "utf8");
				} else {
					await mkdir(dirname(target), { recursive: true });
					await writeFile(target, content, "utf8");
				}
				const after = await stat(target);
				// the tail is what makes a duplicated chunk visible; only useful once the file is longer
				// than this call, so a fresh file echoes its own content
				const tail = after.size > content.length ? tailOf(await readFile(target, "utf8")) : tailOf(content);
				const prefix = existed
					? `Appended ${content.length} chars to ${targetName}; file now ${after.size} chars.`
					: `Created ${target} with ${content.length} chars.`;
				return {
					content: [{ type: "text", text: `${prefix} Ends with: ${tail}` }],
					details: {},
				};
			});
		},
	});
}
