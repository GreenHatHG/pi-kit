/**
 * Write fence inside a sub-agent pane: edit may only target the run's deliverable, and every
 * write payload stays under the per-call cap. Blocks are retryable (no terminate) so the model
 * fixes the path or splits the chunk in the same turn.
 *
 * bash redirection is deliberately NOT fenced: builds and tests must write. That residual risk is
 * covered by the system prompt plus the ON_STOP deliverable check.
 *
 * The size gate alone is not enough. A blocked call was already model output when the gate saw it,
 * so it stays in the history and every later request re-sends it — one poisoned entry gets the whole
 * run rejected by the API forever. Hence the context hook below, which rewrites the outbound copy
 * only (the session file stays append-only) and leaves tool-call ids alone so tool_use/tool_result
 * pairing survives.
 */
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { paneArtifact, paneChunkChars, paneDetailsArtifact } from "../core/pane";
import { onEvent } from "../registry";

function overCapReason(
	toolName: string,
	input: { content?: unknown; edits?: unknown } | undefined,
	cap: number,
): string {
	const payload = payloadChars(toolName, input);
	return (
		`This sub-agent's write payloads must stay under ${cap} characters per call, but this ${toolName} call carries ${payload}. ` +
		`Oversized tool-call payloads can fail on some APIs before the call ever reaches you, killing the whole run silently. ` +
		`Split the content: build the deliverable with one deliverable_append call per section (each under the cap).`
	);
}

function whitelistPaths(): string[] {
	return [paneArtifact(), paneDetailsArtifact()].filter((p): p is string => Boolean(p));
}

export function chunkChars(): number | undefined {
	return paneChunkChars();
}

/** oldText is replaced text, not new model output: only content / edits[].newText count. */
export function payloadChars(toolName: string, input: { content?: unknown; edits?: unknown } | undefined): number {
	if (toolName === "deliverable_append") {
		const content = input?.content;
		return typeof content === "string" ? content.length : 0;
	}
	const edits = input?.edits;
	if (!Array.isArray(edits)) return 0;
	return edits.reduce((sum, e) => {
		const newText = e && typeof e === "object" ? (e as { newText?: unknown }).newText : undefined;
		return sum + (typeof newText === "string" ? newText.length : 0);
	}, 0);
}

/** Absolute compare: the fence path comes from the launcher, already absolute. */
export function pathIsAllowed(inputPath: string | undefined, whitelist: string): boolean {
	if (typeof inputPath !== "string" || !inputPath.trim()) return false;
	return resolve(inputPath) === whitelist;
}

/** No-op when this process was not launched as a fenced pane. */
export function setupWriteFence(pi: ExtensionAPI): void {
	const whitelist = whitelistPaths();
	const cap = chunkChars();
	if (whitelist.length === 0) return;

	onEvent(
		pi,
		"tool_call",
		{
			where: "session/write-fence.ts:write fence",
			note: "Inside a fenced sub-agent pane: edit may only target the --pi-kit-artifact deliverable path",
		},
		(event: unknown) => {
			const e = event as {
				toolName?: string;
				input?: { path?: unknown; content?: unknown; edits?: unknown } | undefined;
			};
			if (e.toolName !== "edit" && e.toolName !== "deliverable_append") return;
			const input = e.input;
			// deliverable_append has no path and always targets the artifact: only the size gate can block it
			if (e.toolName === "deliverable_append") {
				if (cap !== undefined && payloadChars(e.toolName, input) > cap) {
					return { block: true, reason: overCapReason(e.toolName, input, cap) };
				}
				return;
			}
			const inputPath = input?.path;
			if (typeof inputPath === "string" && whitelist.some((path) => pathIsAllowed(inputPath, path))) {
				// in-fence: an unset cap means the size gate is off
				if (cap !== undefined) {
					const payload = payloadChars(e.toolName, input);
					if (payload > cap) {
						return { block: true, reason: overCapReason(e.toolName, input, cap) };
					}
				}
				return;
			}
			return {
				block: true,
				reason:
					`This sub-agent's writes are fenced to these report files: ${whitelist.join(", ")}. ` +
					`The ${e.toolName} call targeted ${typeof inputPath === "string" ? inputPath : "(no path)"}, which is outside the fence. ` +
					`Write your deliverable to the fenced path instead.`,
			};
		},
	);

	onEvent(
		pi,
		"context",
		{
			where: "session/write-fence.ts:history sanitizer",
			note: "Before each LLM call: shrink oversized edit/deliverable_append arguments in outbound history so a poisoned entry cannot kill the run",
		},
		(event: unknown) => {
			if (cap === undefined) return;
			const { messages } = event as { messages?: unknown[] };
			if (!Array.isArray(messages)) return;
			for (const msg of messages) {
				const m = msg as { role?: string; content?: unknown };
				if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
				for (const block of m.content) {
					const call = block as {
						type?: string;
						name?: string;
						arguments?: Record<string, unknown>;
					};
					if (call?.type !== "toolCall") continue;
					if (call.name !== "edit" && call.name !== "deliverable_append") continue;
					if (payloadChars(call.name, call.arguments) <= cap) continue;
					const removed = `[removed: this ${call.name} payload exceeded the ${cap}-character cap and would break the API]`;
					call.arguments =
						call.name === "edit"
							? { edits: [{ oldText: "(oversized edit payload removed)", newText: removed }] }
							: { content: removed };
				}
			}
		},
	);
}
