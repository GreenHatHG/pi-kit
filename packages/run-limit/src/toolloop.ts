import { createHash } from "node:crypto";

interface CallEvent {
	key: string;
	hash: string;
	isError: boolean;
	round: number;
}

export function canonicalizeArgs(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(canonicalizeArgs).join(",")}]`;
	const obj = value as Record<string, unknown>;
	return `{${Object.keys(obj)
		.sort()
		.map((k) => `${JSON.stringify(k)}:${canonicalizeArgs(obj[k])}`)
		.join(",")}}`;
}

export function hashResult(result: unknown): string {
	// Hash only the model-facing content text. The result object also carries per-call metadata
	// (bash structuredContent.wall_time_seconds, details), which made identical outputs hash
	// differently and silently disarmed the identical-run counter (2027-01-01 assembleDebug loop).
	let text: string;
	if (typeof result === "string") {
		text = result;
	} else if (result && typeof result === "object" && Array.isArray((result as { content?: unknown }).content)) {
		const content = (result as { content: Array<{ text?: unknown }> }).content;
		text = content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n");
	} else {
		text = JSON.stringify(result) ?? "";
	}
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export class ToolLoopDetector {
	private prev: CallEvent | null = null;
	private runLen = 0;

	observe(name: string, argsKey: string, resultHash: string, isError: boolean, round: number): number {
		const ev: CallEvent = { key: `${name}\u0000${argsKey}`, hash: resultHash, isError, round };
		if (this.prev && this.prev.key === ev.key) {
			// Parallel duplicates in one assistant message are one decision, not a retry loop.
			if (ev.round === this.prev.round) return this.runLen;
			this.runLen = ev.hash === this.prev.hash && ev.isError === this.prev.isError ? this.runLen + 1 : 1;
		} else {
			this.runLen = 1;
		}
		this.prev = ev;
		return this.runLen;
	}
}
