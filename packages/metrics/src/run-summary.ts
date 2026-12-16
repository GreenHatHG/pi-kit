/**
 * Whole-run metric summary.
 *
 * Each turn's metrics are accumulated while the run proceeds; when the AI fully stops
 * (agent_settled) they compose into one line, so multi-turn tool runs don't flood the session.
 * The accumulator keeps only aggregate numbers (field sums + first TTFT), never per-turn records.
 * Aggregation and formatting are pure logic, unit-testable without a Pi runtime.
 */

import { computeRateUsdPerM, formatDone, formatDuration, formatNumber, withStamp } from "./format-utils.ts";

const TPS_DECIMAL_PLACES = 1;
const RATE_DECIMAL_PLACES = 2;
const MS_PER_SECOND = 1_000;

/** The shape of one turn the summary reads; TurnTelemetry satisfies it structurally. */
export interface SummaryTurn {
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	timing: {
		/** Time from turn start to the first token (ms). */
		ttftMs: number | null;
		stallMs: number;
		stallCount: number;
	};
	/** Turn TPS; null when the sample was too small to measure. */
	tps: number | null;
	/** List-price cost breakdown; null when the provider returned no cost. */
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	} | null;
}

/** Summary of one whole run. */
export interface RunSummary {
	/** Turns included in the summary. */
	turns: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	/** Output-token-weighted blended TPS; null when no usable sample exists. */
	tps: number | null;
	/** First measurable TTFT of the run (ms) — how long the user waited for the first token. */
	ttftMs: number | null;
	stallMs: number;
	stallCount: number;
	/** Sum of per-turn list-price costs; null when all are missing. */
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	} | null;
	/** Whole-run rate per million tokens; null when the data is insufficient. */
	rateUsdPerMTokens: number | null;
}

/**
 * Incremental whole-run accumulator.
 *
 * - Memory grows with the number of aggregate fields, not with turns.
 * - TPS is weighted by output tokens: whole-run output ÷ sum of generation times, so a turn with
 *   tiny output cannot skew the result. Per-turn generation time is back-derived from
 *   `output / tps` so no intermediate value needs storing.
 * - TTFT keeps the first measurable value: that is what the user perceives.
 * - The rate uses actually billed money when present, never mixing billed and list price.
 */
export interface RunAccumulator {
	/** Adds one turn; effectiveCostUsd is the actually billed amount (billed first, else list price). */
	add(turn: SummaryTurn, effectiveCostUsd?: number | null): void;
	/** Summarizes the accumulated data; null when no turn was ever added. */
	summarize(): RunSummary | null;
}

function isUsableCost(value: number | null | undefined): value is number {
	return value !== undefined && value !== null && Number.isFinite(value) && value >= 0;
}

export function createRunAccumulator(): RunAccumulator {
	let turns = 0;
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let total = 0;
	let stallMs = 0;
	let stallCount = 0;
	let ttftMs: number | null = null;
	let costInput = 0;
	let costOutput = 0;
	let costCacheRead = 0;
	let costCacheWrite = 0;
	let costTotal = 0;
	let hasCost = false;
	let billedTotal = 0;
	let hasBilled = false;
	let measuredOutput = 0;
	let generationMs = 0;

	return {
		/**
		 * Adds one turn: updates the sums, the first measurable TTFT, and the output-weighted
		 * generation time. Side effects: `turns` increments; the first non-null TTFT wins.
		 */
		add(turn: SummaryTurn, effectiveCostUsd: number | null = null): void {
			turns += 1;
			input += turn.tokens.input;
			output += turn.tokens.output;
			cacheRead += turn.tokens.cacheRead;
			cacheWrite += turn.tokens.cacheWrite;
			total += turn.tokens.total;
			stallMs += turn.timing.stallMs;
			stallCount += turn.timing.stallCount;
			if (ttftMs === null && turn.timing.ttftMs !== null) ttftMs = turn.timing.ttftMs;
			if (turn.cost) {
				costInput += turn.cost.input;
				costOutput += turn.cost.output;
				costCacheRead += turn.cost.cacheRead;
				costCacheWrite += turn.cost.cacheWrite;
				costTotal += turn.cost.total;
				hasCost = true;
			}
			if (isUsableCost(effectiveCostUsd)) {
				billedTotal += effectiveCostUsd;
				hasBilled = true;
			}
			if (turn.tps !== null && turn.tps > 0 && turn.tokens.output > 0) {
				measuredOutput += turn.tokens.output;
				generationMs += (turn.tokens.output / turn.tps) * MS_PER_SECOND;
			}
		},
		/**
		 * Summarizes the data: blended TPS and whole-run rate. Returns null before any turn was
		 * added so callers never emit an empty line.
		 */
		summarize(): RunSummary | null {
			if (turns === 0) return null;
			const scale = 10 ** TPS_DECIMAL_PLACES;
			const blendedTps =
				measuredOutput > 0 && generationMs > 0
					? Math.round((measuredOutput / (generationMs / MS_PER_SECOND)) * scale) / scale
					: null;
			const effectiveCost = hasBilled ? billedTotal : hasCost ? costTotal : null;
			return {
				turns,
				tokens: { input, output, cacheRead, cacheWrite, total },
				tps: blendedTps,
				ttftMs,
				stallMs,
				stallCount,
				cost: hasCost
					? {
							input: costInput,
							output: costOutput,
							cacheRead: costCacheRead,
							cacheWrite: costCacheWrite,
							total: costTotal,
						}
					: null,
				rateUsdPerMTokens: computeRateUsdPerM(effectiveCost, total),
			};
		},
	};
}

/**
 * Composes the one-line run summary: time · run duration · since-load · TPS · TTFT · in · out · stall · rate.
 *
 * `sessionElapsedMs` sums the active time of all settled runs since this load (in memory only,
 * reset by /reload and /resume); omitted or 0 hides the segment. `prefix` is the smart-date stamp
 * computed by the caller; omitted means no prefix.
 */
export function composeRunSummary(
	summary: RunSummary,
	elapsedMs: number | null,
	sessionElapsedMs: number | null = null,
	prefix: string | null = null,
): string {
	const parts: string[] = [];
	if (elapsedMs !== null && elapsedMs > 0) {
		parts.push(`⏱ ${formatDone(elapsedMs)}`);
	}
	if (sessionElapsedMs !== null && sessionElapsedMs > 0) {
		parts.push(`since load ${formatDuration(sessionElapsedMs / MS_PER_SECOND)}`);
	}
	parts.push(summary.tps === null ? "TPS —" : `TPS ${summary.tps.toFixed(TPS_DECIMAL_PLACES)} tok/s`);
	if (summary.ttftMs !== null) {
		parts.push(`TTFT ${formatDuration(summary.ttftMs / MS_PER_SECOND)}`);
	}
	parts.push(`in ${formatNumber(summary.tokens.input)}`);
	parts.push(`out ${formatNumber(summary.tokens.output)}`);
	if (summary.stallMs > 0) {
		parts.push(`stall ${formatDuration(summary.stallMs / MS_PER_SECOND)}×${summary.stallCount}`);
	}
	if (summary.rateUsdPerMTokens !== null) {
		parts.push(`$${summary.rateUsdPerMTokens.toFixed(RATE_DECIMAL_PLACES)}/M`);
	}
	return withStamp(parts.join(" · "), prefix);
}
