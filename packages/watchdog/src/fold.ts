import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CONTINUATION_MESSAGE_TYPE, DECISION_MESSAGE_TYPE, FOLD_MESSAGE_TYPE, STOP_MESSAGE_TYPE } from "./constants.ts";
import { isRecord } from "./utils.ts";

function exchangeIdOf(message: Record<string, unknown>): string | undefined {
	const details = message.details;
	if (!isRecord(details)) return undefined;
	const exchangeId = details.exchangeId;
	return typeof exchangeId === "string" && exchangeId.length > 0 ? exchangeId : undefined;
}

function decisionExchangeId(message: unknown): string | undefined {
	if (!isRecord(message) || message.role !== "custom") return undefined;
	if (message.customType !== DECISION_MESSAGE_TYPE) return undefined;
	return exchangeIdOf(message);
}

function stopMarker(message: unknown): { exchangeId: string; toolCallId: string } | undefined {
	if (!isRecord(message) || message.role !== "custom") return undefined;
	if (message.customType !== STOP_MESSAGE_TYPE) return undefined;
	const exchangeId = exchangeIdOf(message);
	const details = message.details;
	const toolCallId = isRecord(details) ? details.toolCallId : undefined;
	if (exchangeId === undefined || typeof toolCallId !== "string" || toolCallId.length === 0) return undefined;
	return { exchangeId, toolCallId };
}

function sameExchange(message: unknown, customType: string, exchangeId: string): boolean {
	if (!isRecord(message) || message.role !== "custom" || message.customType !== customType) return false;
	const details = message.details;
	if (!isRecord(details)) return false;
	return details.exchangeId === exchangeId;
}

function carriesToolCall(message: unknown, toolCallId: string): boolean {
	if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return false;
	return message.content.some((block) => {
		if (!isRecord(block)) return false;
		const isToolCall = block.type === "toolCall" || block.type === "tool_use";
		return isToolCall && block.id === toolCallId;
	});
}

/**
 * Hide finished watchdog exchanges from the request view (the saved session is never rewritten).
 *
 * A decision exchange starts at a `pi-watchdog:nudge` and folds only on a terminal marker with the
 * same `exchangeId`: a `:continuation` (keep the continuation message itself, drop the rest) or a
 * `:fold` (drop the marker too). A proactive stop (`:stopped`) folds the mirror image — the range
 * ENDS at the marker and starts at the assistant row carrying the tool call it names.
 *
 * Without a terminal marker the exchange may still be live, so nothing is folded — fail closed rather
 * than risk deleting a prompt the model still needs to answer. A stop whose anchor is gone (compacted)
 * keeps its rows for the same reason.
 *
 * Pure over the saved messages: linking uses only each message's own customType, exchangeId and
 * toolCallId, so the result is stable across resume/reload/branch.
 */
export function foldWatchdogContext<T extends object>(messages: T[]): T[] {
	const drop = new Array<boolean>(messages.length).fill(false);
	for (let i = 0; i < messages.length; i += 1) {
		const exchangeId = decisionExchangeId(messages[i]);
		if (exchangeId === undefined) continue;
		let end = -1; // drop range [i, end)
		let complete = false;
		let assistantRow = -1; // mistake evidence: stays in view next to the next check's prompt
		let mistakeInMarker: string | undefined;
		for (let j = i + 1; j < messages.length; j += 1) {
			const message: unknown = messages[j];
			if (isRecord(message) && message.role === "custom") {
				if (sameExchange(message, CONTINUATION_MESSAGE_TYPE, exchangeId)) {
					end = j; // keep the continuation itself
					complete = true;
				} else if (sameExchange(message, FOLD_MESSAGE_TYPE, exchangeId)) {
					end = j + 1;
					complete = true;
					const details = (message as { details?: unknown }).details;
					if (isRecord(details) && typeof details.mistake === "string" && details.mistake.length > 0) {
						mistakeInMarker = details.mistake;
					}
				}
				break; // other custom messages are a boundary; keep them
			}
			if (isRecord(message) && (message.role === "assistant" || message.role === "toolResult")) {
				if (message.role === "assistant" && assistantRow < 0) assistantRow = j;
				continue;
			}
			break; // real user messages, summaries: keep them
		}
		if (!complete || end < 0) continue; // fail closed: no end marker, keep everything
		for (let k = i; k < end; k += 1) drop[k] = true;
		if (mistakeInMarker !== undefined && assistantRow >= 0) drop[assistantRow] = false;
		i = end - 1;
	}
	for (let i = 0; i < messages.length; i += 1) {
		const marker = stopMarker(messages[i]);
		if (marker === undefined) continue;
		let start = -1;
		for (let j = i - 1; j >= 0; j -= 1) {
			if (carriesToolCall(messages[j], marker.toolCallId)) {
				start = j;
				break;
			}
			// Anything other than the run's own rows means the call is gone: keep the rows.
			const message: unknown = messages[j];
			if (isRecord(message) && (message.role === "assistant" || message.role === "toolResult")) continue;
			break;
		}
		if (start < 0) continue;
		for (let k = start; k <= i; k += 1) drop[k] = true;
	}
	return drop.some(Boolean) ? messages.filter((_, index) => !drop[index]) : messages;
}

export function registerWatchdogContextFolding(pi: ExtensionAPI): void {
	pi.on("context", (event) => ({ messages: foldWatchdogContext(event.messages) }));
}
