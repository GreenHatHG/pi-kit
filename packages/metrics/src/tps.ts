/**
 * Token generation metrics for Pi (on-stop display only).
 *
 * Per turn: measures TPS/TTFT/stall/cost from the assistant message stream and writes a `tps`
 * session entry (persisted, restored on /resume). The session area stays untouched while running.
 * At agent_settled the whole run composes into ONE summary line (duration, blended TPS, TTFT,
 * in/out tokens, stalls, cost rate).
 */

import { performance } from "node:perf_hooks";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	computeRateUsdPerM,
	createStampFormatter,
	formatDuration,
	formatNumber,
	type StampFormatter,
	withStamp,
} from "./format-utils.ts";
import { notifyWithSource } from "./notice.ts";
import { composeRunSummary, createRunAccumulator, type RunAccumulator } from "./run-summary.ts";
import type { ElapsedTracker } from "./turn-elapsed.ts";

interface TurnStartEvent {
	type: "turn_start";
	turnIndex: number;
	timestamp: number;
}

interface TurnEndEvent {
	type: "turn_end";
	turnIndex: number;
}

interface MessageEvent {
	type: string;
	message: unknown;
}

interface SessionTreeEvent {
	type: "session_tree";
	newLeafId: string | null;
	oldLeafId: string | null;
}

interface ToolExecutionStartEvent {
	type: "tool_execution_start";
	toolCallId: string;
	toolName: string;
	args: unknown;
}

interface TurnTelemetry {
	model: { provider: string; modelId: string };
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	timing: {
		ttftMs: number | null;
		totalMs: number;
		generationMs: number;
		streamMs: number | null;
		stallMs: number;
		stallCount: number;
		messageCount: number;
	};
	tps: number | null;
	isPrimaryBranch: boolean;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	} | null;
	rateUsdPerMTokens: number | null;
	timestamp: number;
}

interface TurnTiming {
	turnIndex: number;
	turnStartMs: number;
	lastUpdateMs: number;
	firstTokenMs: number | null;
	currentMessageStartMs: number | null;
	assistantMessages: AssistantMessage[];
	totalGenerationMs: number;
	updateCount: number;
	firstStreamUpdateMs: number | null;
	lastStreamUpdateMs: number;
	stallMs: number;
	stallCount: number;
	inStall: boolean;
	messageCount: number;
	isToolCall: boolean;
	isPrimaryBranch: boolean;
}

interface SessionEntryLike {
	id: string;
	parentId?: string | null;
	type: string;
	customType?: string;
	data?: unknown;
	timestamp?: number | string;
	[key: string]: unknown;
}

const STALL_THRESHOLD_MS = 500;

function isAssistantMessage(message: unknown): message is AssistantMessage {
	if (!message || typeof message !== "object") return false;
	const candidate = message as Record<string, unknown>;
	if (candidate.role !== "assistant" || typeof candidate.usage !== "object" || candidate.usage === null) {
		return false;
	}
	const usage = candidate.usage as Record<string, unknown>;
	return typeof usage.input === "number" && typeof usage.output === "number";
}

function buildTelemetry(timing: TurnTiming, turnEndMs: number): TurnTelemetry | null {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let totalTokens = 0;
	let costInput = 0;
	let costOutput = 0;
	let costCacheRead = 0;
	let costCacheWrite = 0;
	let costTotal = 0;
	let hasCost = false;
	let model: { provider: string; modelId: string } | null = null;

	for (const message of timing.assistantMessages) {
		const usage = message.usage;
		input += usage.input || 0;
		output += usage.output || 0;
		cacheRead += usage.cacheRead || 0;
		cacheWrite += usage.cacheWrite || 0;
		totalTokens += usage.totalTokens || 0;
		if (usage.cost) {
			costInput += usage.cost.input || 0;
			costOutput += usage.cost.output || 0;
			costCacheRead += usage.cost.cacheRead || 0;
			costCacheWrite += usage.cost.cacheWrite || 0;
			costTotal += usage.cost.total || 0;
			hasCost = true;
		}
		if (!model && message.provider && message.model) {
			model = { provider: message.provider, modelId: message.model };
		}
	}

	const firstTokenMs = timing.firstTokenMs;
	if (output <= 0 || firstTokenMs === null || !model) return null;

	const totalMs = turnEndMs - timing.turnStartMs;
	const streamMs =
		timing.updateCount > 0 && timing.firstStreamUpdateMs !== null
			? timing.lastStreamUpdateMs - timing.firstStreamUpdateMs
			: null;
	const averageGap = streamMs !== null && timing.updateCount > 1 ? streamMs / (timing.updateCount - 1) : 0;

	/**
	 * "Primary branch" = clean continuous streaming: enough updates, no dominant stalls.
	 * Only it can raise the per-model TPS cap used to dampen tool-call turns.
	 */
	const primary =
		streamMs !== null &&
		streamMs >= 1 &&
		timing.updateCount >= 5 &&
		averageGap >= 1 &&
		timing.stallMs < streamMs &&
		streamMs - timing.stallMs >= 200 &&
		timing.stallMs < streamMs - timing.stallMs;

	let tps: number | null;
	let isPrimaryBranch = false;
	if (primary && streamMs !== null) {
		tps = Math.round((output / ((streamMs - timing.stallMs) / 1000)) * 10) / 10;
		isPrimaryBranch = true;
	} else if (timing.updateCount >= 2 && timing.totalGenerationMs >= 200) {
		let effectiveMs = timing.totalGenerationMs - timing.stallMs;
		if (effectiveMs < 200 || timing.stallMs > timing.totalGenerationMs * 0.85) {
			effectiveMs = Math.max(timing.totalGenerationMs - timing.stallMs / 2, 200);
		} else {
			effectiveMs = Math.max(effectiveMs, 200);
		}
		tps = Math.round((output / (effectiveMs / 1000)) * 10) / 10;
	} else {
		tps = null;
	}

	if (tps !== null && tps > 10_000) {
		tps = null;
		isPrimaryBranch = false;
	}

	return {
		model,
		tokens: { input, output, cacheRead, cacheWrite, total: totalTokens },
		timing: {
			ttftMs: firstTokenMs - timing.turnStartMs,
			totalMs,
			generationMs: timing.totalGenerationMs,
			streamMs,
			stallMs: timing.stallMs,
			stallCount: timing.stallCount,
			messageCount: timing.messageCount,
		},
		tps,
		isPrimaryBranch,
		cost: hasCost
			? { input: costInput, output: costOutput, cacheRead: costCacheRead, cacheWrite: costCacheWrite, total: costTotal }
			: null,
		rateUsdPerMTokens: computeRateUsdPerM(hasCost ? costTotal : null, totalTokens),
		timestamp: Date.now(),
	};
}

function composeDisplayString(telemetry: TurnTelemetry, prefix: string | null): string {
	const parts = [telemetry.tps === null ? "TPS —" : `TPS ${telemetry.tps.toFixed(1)} tok/s`];
	if (telemetry.timing.ttftMs !== null) {
		parts.push(`TTFT ${formatDuration(telemetry.timing.ttftMs / 1000)}`);
	}
	parts.push(formatDuration(telemetry.timing.totalMs / 1000));
	parts.push(`in ${formatNumber(telemetry.tokens.input)}`);
	parts.push(`out ${formatNumber(telemetry.tokens.output)}`);
	if (telemetry.timing.stallMs > 0) {
		parts.push(`stall ${formatDuration(telemetry.timing.stallMs / 1000)}×${telemetry.timing.stallCount}`);
	}
	if (telemetry.rateUsdPerMTokens !== null) {
		parts.push(`$${telemetry.rateUsdPerMTokens.toFixed(2)}/M`);
	}
	return withStamp(parts.join(" · "), prefix);
}

/** Replays the newest persisted metric line of the current branch after /resume or a branch switch. */
function restoreTPSNotification(
	ctx: ExtensionContext,
	schedule: (callback: () => void) => void,
	stamp: StampFormatter,
): void {
	if (!ctx.hasUI) return;
	const entries = ctx.sessionManager.getBranch() as SessionEntryLike[];
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "custom" || entry.customType !== "tps") continue;
		const data = entry.data as Record<string, unknown> | null | undefined;
		if (!data) continue;
		if (typeof data.model === "object" && data.model !== null) {
			schedule(() => {
				const prefix = stamp.stamp(typeof data.timestamp === "number" ? data.timestamp : Number.NaN);
				notifyWithSource({
					ctx,
					level: "info",
					message: composeDisplayString(data as unknown as TurnTelemetry, prefix),
				});
			});
			return;
		}
		// Legacy entries from before telemetry was persisted: the rendered line was stored verbatim.
		if (typeof data.message === "string") {
			schedule(() => notifyWithSource({ ctx, level: "info", message: data.message as string }));
			return;
		}
	}
}

/** Injectable dependencies: the shared run clock, plus the shared smart-date prefix. */
interface TpsOptions {
	tracker: ElapsedTracker;
	/** Optional so tests can omit it; production wiring always passes the shared instance. */
	stamp?: StampFormatter | undefined;
}

/**
 * Registers the metric events: per-turn telemetry into `tps` session entries, one summary line
 * at agent_settled.
 */
export default function tpsExtension(pi: ExtensionAPI, options: TpsOptions): void {
	const stamp = options.stamp ?? createStampFormatter();
	let currentTiming: TurnTiming | null = null;
	/** This run's accumulator; agent_settled composes one line from it. */
	let runAccumulator: RunAccumulator = createRunAccumulator();
	/** Active time of all settled runs since this load (ms); shown as "since load" (in memory only). */
	let sessionElapsedMs = 0;
	const tpsCaps = new Map<string, number>();
	const restoreTimers = new Set<ReturnType<typeof setTimeout>>();

	const clearState = () => {
		currentTiming = null;
		runAccumulator = createRunAccumulator();
		sessionElapsedMs = 0;
		for (const timer of restoreTimers) clearTimeout(timer);
		restoreTimers.clear();
	};

	const scheduleRestore = (callback: () => void) => {
		const timer = setTimeout(() => {
			restoreTimers.delete(timer);
			callback();
		}, 0);
		restoreTimers.add(timer);
	};

	pi.on("session_shutdown", () => {
		clearState();
	});

	pi.on("session_start", (_event, ctx) => {
		clearState();
		// The restored line carries the full date again; later same-day lines omit it.
		stamp.reset();
		restoreTPSNotification(ctx, scheduleRestore, stamp);
	});

	pi.on("session_tree", (_event: SessionTreeEvent, ctx) => {
		// A branch switch drops this run's partial data but keeps the since-load total: agent time
		// already spent in this process still counts.
		runAccumulator = createRunAccumulator();
		stamp.reset();
		restoreTPSNotification(ctx, scheduleRestore, stamp);
	});

	pi.on("turn_start", (event: TurnStartEvent) => {
		currentTiming = {
			turnIndex: event.turnIndex,
			turnStartMs: performance.now(),
			lastUpdateMs: performance.now(),
			firstTokenMs: null,
			currentMessageStartMs: null,
			assistantMessages: [],
			totalGenerationMs: 0,
			updateCount: 0,
			firstStreamUpdateMs: null,
			lastStreamUpdateMs: 0,
			stallMs: 0,
			stallCount: 0,
			inStall: false,
			messageCount: 0,
			isToolCall: false,
			isPrimaryBranch: false,
		};
	});

	pi.on("message_start", (event: MessageEvent) => {
		if (!currentTiming || !isAssistantMessage(event.message)) return;
		const now = performance.now();
		currentTiming.currentMessageStartMs = now;
		currentTiming.messageCount++;
		currentTiming.lastUpdateMs = now;
		currentTiming.inStall = false;
	});

	pi.on("message_update", (event: MessageEvent) => {
		if (!currentTiming || !isAssistantMessage(event.message)) return;
		const now = performance.now();
		if (currentTiming.firstTokenMs === null) {
			currentTiming.firstTokenMs = now;
			currentTiming.lastUpdateMs = now;
			return;
		}

		currentTiming.updateCount++;
		if (currentTiming.firstStreamUpdateMs === null) currentTiming.firstStreamUpdateMs = now;
		currentTiming.lastStreamUpdateMs = now;
		const gap = now - currentTiming.lastUpdateMs;
		if (gap >= STALL_THRESHOLD_MS) {
			if (!currentTiming.inStall) currentTiming.stallCount++;
			currentTiming.inStall = true;
			currentTiming.stallMs += gap;
		} else {
			currentTiming.inStall = false;
		}
		currentTiming.lastUpdateMs = now;
	});

	pi.on("tool_execution_start", (_event: ToolExecutionStartEvent) => {
		if (currentTiming) currentTiming.isToolCall = true;
	});

	pi.on("message_end", (event: MessageEvent) => {
		if (!currentTiming || !isAssistantMessage(event.message)) return;
		const now = performance.now();
		if (currentTiming.currentMessageStartMs !== null) {
			currentTiming.totalGenerationMs += now - currentTiming.currentMessageStartMs;
			currentTiming.currentMessageStartMs = null;
		}
		currentTiming.assistantMessages.push(event.message);
		currentTiming.lastUpdateMs = now;
	});

	pi.on("turn_end", (event: TurnEndEvent) => {
		const timing = currentTiming;
		if (!timing || timing.turnIndex !== event.turnIndex) return;
		currentTiming = null;
		const telemetry = buildTelemetry(timing, performance.now());
		if (!telemetry) return;

		const modelKey = `${telemetry.model.provider}:${telemetry.model.modelId}`;
		if (telemetry.isPrimaryBranch && telemetry.tps !== null) {
			const currentCap = tpsCaps.get(modelKey);
			if (currentCap === undefined || telemetry.tps > currentCap) tpsCaps.set(modelKey, telemetry.tps);
		}
		// A turn that spent most of its time in tool calls has a meaningless rate; clamp it to the
		// best streaming rate this model has shown so the summary doesn't understate throughput.
		if (timing.isToolCall && telemetry.tps !== null) {
			const cap = tpsCaps.get(modelKey);
			telemetry.tps = cap === undefined ? null : Math.min(telemetry.tps, cap);
		}

		pi.appendEntry<TurnTelemetry>("tps", telemetry);
		// Accumulate before any early return: the summary only shows when the run stops.
		runAccumulator.add(telemetry, telemetry.cost?.total ?? null);
	});

	pi.on("agent_settled", (_event, ctx: ExtensionContext) => {
		// This module owns the run clock settlement (the single settlement owner); read then reset,
		// so the summary duration is exactly what the spinner was showing.
		const settlement = options.tracker.currentRun();
		options.tracker.resetRun();
		// Add to the total before the empty check: runs without tokens still consumed wall time.
		if (settlement && settlement.elapsedMs > 0) sessionElapsedMs += settlement.elapsedMs;
		const aggregate = runAccumulator.summarize();
		if (aggregate === null) return;
		const elapsedMs = settlement && settlement.elapsedMs > 0 ? settlement.elapsedMs : null;
		const sessionTotalMs = sessionElapsedMs > 0 ? sessionElapsedMs : null;
		// The smart-date prefix is computed at this moment; late re-sends would reuse it.
		const prefix = stamp.stamp(Date.now());
		// This run is settled: swap in an empty accumulator so the next run starts from zero.
		runAccumulator = createRunAccumulator();
		if (!ctx.hasUI) return;
		notifyWithSource({
			ctx,
			level: "info",
			message: composeRunSummary(aggregate, elapsedMs, sessionTotalMs, prefix),
		});
	});
}
