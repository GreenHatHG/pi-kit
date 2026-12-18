import { DECISION_CONTINUE, type Decision } from "./constants.ts";
import type { DecisionCardData } from "./decision-card.ts";
import { isRecord } from "./utils.ts";

// Only the NEWEST assistant row counts: a terminated tool-batch run carries no "aborted" row at all.
export function runWasAborted(messages: unknown): boolean {
	if (!Array.isArray(messages)) return false;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i] as { role?: unknown; stopReason?: unknown } | undefined;
		if (msg?.role !== "assistant") continue;
		return msg.stopReason === "aborted";
	}
	return false;
}

export function decisionOutcome(
	window: {
		decision?: Decision;
		failed?: boolean;
	},
	superseded: boolean,
): DecisionCardData["outcome"] {
	if (superseded) return "superseded";
	if (window.decision !== undefined) return window.decision === DECISION_CONTINUE ? "continue" : "stop";
	if (window.failed === true) return "failed";
	return "empty";
}

// The settle boundary carries no run messages, so this reads the branch like
// lastAssistantTextFromBranch: the newest assistant row IS the run that just ended.
export function branchEndsWithAssistantError(ctx: { sessionManager: { getBranch(): unknown[] } }): boolean {
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i -= 1) {
			const entry = branch[i] as { type?: unknown; message?: unknown } | undefined;
			if (entry?.type !== "message") continue;
			const msg = entry.message as { role?: unknown; stopReason?: unknown } | undefined;
			if (!isRecord(msg) || msg.role !== "assistant") continue;
			return msg.stopReason === "error";
		}
		return false;
	} catch {
		return false;
	}
}

// Pi emits agent_end once per internal retry attempt: the newest assistant row decides.
export function runError(messages: unknown): string | undefined {
	if (!Array.isArray(messages)) return undefined;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i] as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined;
		if (msg?.role !== "assistant") continue;
		if (msg.stopReason !== "error") return undefined;
		return typeof msg.errorMessage === "string" ? msg.errorMessage : "";
	}
	return undefined;
}

function lastAssistantText(messages: unknown): string | undefined {
	if (!Array.isArray(messages)) return undefined;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i] as { role?: unknown; content?: unknown } | undefined;
		if (msg?.role !== "assistant") continue;
		if (!Array.isArray(msg.content)) return undefined;
		for (const block of msg.content as { type?: unknown; text?: unknown }[]) {
			if (isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
				return block.text;
			}
		}
		return undefined;
	}
	return undefined;
}

// pi saves the assistant message before its tool batch runs, so the branch already holds it at
// execute time. Scanning backwards so a retried run can't fool the scan.
export function turnCarriesText(toolCallId: string, ctx: { sessionManager: { getBranch(): unknown[] } }): boolean {
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i -= 1) {
			const entry = branch[i] as { type?: unknown; message?: unknown } | undefined;
			if (entry?.type !== "message") continue;
			const msg = entry.message as { role?: unknown; content?: unknown } | undefined;
			if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
			if (
				!(msg.content as { type?: unknown; id?: unknown }[]).some(
					(b) => isRecord(b) && (b.type === "toolCall" || b.type === "tool_use") && b.id === toolCallId,
				)
			)
				continue;
			return (msg.content as { type?: unknown; text?: unknown }[]).some(
				(b) => isRecord(b) && b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0,
			);
		}
		return true; // Fail open: never block a stop on a guess.
	} catch {
		return true;
	}
}

// The settle boundary carries no run messages, so this reads the branch: the run that just ended is
// the branch tip, so the newest assistant row IS this turn's.
export function lastAssistantTextFromBranch(ctx: { sessionManager: { getBranch(): unknown[] } }): string | undefined {
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i -= 1) {
			const entry = branch[i] as { type?: unknown; message?: unknown } | undefined;
			if (entry?.type !== "message") continue;
			const msg = entry.message as { role?: unknown } | undefined;
			if (!isRecord(msg) || msg.role !== "assistant") continue;
			return lastAssistantText([msg]);
		}
	} catch {
		return undefined;
	}
	return undefined;
}

export function hasMessages(ctx: { sessionManager: { getBranch(): { type?: unknown }[] } }): boolean {
	try {
		return ctx.sessionManager.getBranch().some((e) => e.type === "message");
	} catch {
		return true; // Read failed: treat as non-empty, never count down on a guess.
	}
}
