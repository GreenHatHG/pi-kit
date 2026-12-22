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
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DEFAULT_CHUNK_CHARS, flagValue, PANE_FLAGS, paneChunkChars } from "../core/pane";

/** The deliverable path this pane was launched with; undefined in a main session. */
export function artifactPath(): string | undefined {
	return flagValue(PANE_FLAGS.artifact)?.trim() || undefined;
}

function tailOf(content: string): string {
	const tail = content.slice(-80).replace(/\s+/g, " ").trim();
	return tail ? `"${tail}"` : "(empty)";
}

/** Call only inside a pane launched with --pi-kit-artifact; inert otherwise. */
export function setupAppendTool(pi: ExtensionAPI): void {
	const target = artifactPath();
	if (!target) return;
	const chunkMaxChars = paneChunkChars() ?? DEFAULT_CHUNK_CHARS;

	pi.registerTool({
		name: "deliverable_append",
		label: "Append to deliverable",
		description: [
			`Append one chunk to your deliverable file (${target}) — the ONLY way to build it up.`,
			"No path parameter: every call targets the deliverable. First call creates it, later calls append at the end.",
			`Build the deliverable in order, one section per call; content is limited to ${chunkMaxChars} characters per call.`,
			"Correcting earlier text: use edit.",
		].join(" "),
		parameters: Type.Object({
			content: Type.String({
				description: "The next chunk of the deliverable (one section). Never re-send content already in the file.",
			}),
		}),
		async execute(_toolCallId, params) {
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
					? `Appended ${content.length} chars; file now ${after.size} chars.`
					: `Created ${target} with ${content.length} chars.`;
				return {
					content: [{ type: "text", text: `${prefix} Ends with: ${tail}` }],
					details: {},
				};
			});
		},
	});
}
