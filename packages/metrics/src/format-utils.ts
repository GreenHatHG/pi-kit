/**
 * Pure formatting helpers shared by the spinner, the on-stop summary, and restore.
 * Pure on purpose: tests run without a Pi runtime, and the modules stay free of import cycles.
 */

const MS_PER_SECOND = 1_000;
const SECOND = 1;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

const THOUSAND = 1_000;
const MILLION = 1_000_000;
const BILLION = 1_000_000_000;

const TOKEN_DECIMAL_PLACES = 1;
/** Integer values collapse back to whole numbers (2K, not 2.0K). */
const ZERO_DECIMAL_SUFFIX = ".0";
const DURATION_DECIMAL_PLACES = 1;
const RATE_DECIMAL_PLACES = 2;

/**
 * Duration unit table: label, seconds per unit, and the next-smaller unit to pair when only one
 * unit shows. Years and months skip weeks and pair with days ("1y 0w" carries no information).
 */
const DURATION_UNITS: ReadonlyArray<readonly [string, number, string | null]> = [
	["y", YEAR, "d"],
	["mo", MONTH, "d"],
	["w", WEEK, "d"],
	["d", DAY, "h"],
	["h", HOUR, "m"],
	["m", MINUTE, "s"],
	["s", SECOND, null],
];

/** Spinner text: compact seconds/minutes. */
export function formatTick(ms: number): string {
	const totalSec = Math.floor(ms / MS_PER_SECOND);
	if (totalSec < MINUTE) return `${totalSec}s`;
	const m = Math.floor(totalSec / MINUTE);
	const s = totalSec % MINUTE;
	return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

/** Settled durations: precise to one decimal. */
export function formatDone(ms: number): string {
	const sec = ms / MS_PER_SECOND;
	if (sec < MINUTE) return `${sec.toFixed(DURATION_DECIMAL_PLACES)}s`;
	const m = Math.floor(sec / MINUTE);
	const s = sec - m * MINUTE;
	return `${m}m ${s.toFixed(DURATION_DECIMAL_PLACES)}s`;
}

/** Compact token counts: 1.2K / 2M / 1.5B. */
export function formatNumber(num: number): string {
	if (num < THOUSAND) return String(num);

	const [value, suffix] =
		num >= BILLION ? [num / BILLION, "B"] : num >= MILLION ? [num / MILLION, "M"] : [num / THOUSAND, "K"];
	const formatted = value.toFixed(TOKEN_DECIMAL_PLACES);
	return formatted.endsWith(ZERO_DECIMAL_SUFFIX) ? `${value.toFixed(0)}${suffix}` : `${formatted}${suffix}`;
}

/** Loose duration display: at most two units (1m 0s, 1mo 0d). */
export function formatDuration(totalSeconds: number): string {
	if (totalSeconds < MINUTE) return `${totalSeconds.toFixed(DURATION_DECIMAL_PLACES)}s`;

	const parts: Array<{ value: number; label: string }> = [];
	let remaining = Math.round(totalSeconds);

	for (const [label, seconds] of DURATION_UNITS) {
		if (remaining >= seconds) {
			parts.push({ value: Math.floor(remaining / seconds), label });
			remaining %= seconds;
		}
	}

	if (parts.length === 1) {
		const companion = DURATION_UNITS.find(([label]) => label === parts[0]?.label)?.[2];
		if (companion) parts.push({ value: 0, label: companion });
	}

	return parts
		.slice(0, 2)
		.map(({ value, label }) => `${value}${label}`)
		.join(" ");
}

/** Cost (USD) divided by token count, priced per million tokens; null when the data is unusable. */
export function computeRateUsdPerM(costUsd: number | null, totalTokens: number): number | null {
	if (costUsd === null || !Number.isFinite(costUsd) || costUsd < 0) return null;
	if (!Number.isFinite(totalTokens) || totalTokens <= 0) return null;
	const rate = costUsd / (totalTokens / MILLION);
	if (!Number.isFinite(rate) || rate < 0) return null;
	const scale = 10 ** RATE_DECIMAL_PLACES;
	return Math.round(rate * scale) / scale;
}

/** Milliseconds to a valid Date; null when unusable (including out-of-range values like 1e300). */
function toValidDate(ms: number | null | undefined): Date | null {
	if (ms === null || ms === undefined || !Number.isFinite(ms)) return null;
	const date = new Date(ms);
	return Number.isFinite(date.getTime()) ? date : null;
}

const pad2 = (value: number) => String(value).padStart(2, "0");

function dateKeyOf(date: Date): string {
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function timeOf(date: Date): string {
	return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** Smart date prefix: the date appears only when it changed since the previous stamp. */
export interface StampFormatter {
	/** Row prefix for that moment; null for invalid times. Same-day calls return time only. */
	stamp(ms: number | null | undefined): string | null;
	/** Forgets the last date so the next stamp carries the full date again (load/restore). */
	reset(): void;
}

/**
 * Builds the shared smart-date prefix. Metric lines in one session must share one instance,
 * otherwise dates repeat on every line or go missing.
 */
export function createStampFormatter(): StampFormatter {
	let lastDateKey: string | null = null;
	return {
		stamp(ms) {
			const date = toValidDate(ms);
			if (date === null) return null;
			const key = dateKeyOf(date);
			const time = timeOf(date);
			if (key === lastDateKey) return time;
			lastDateKey = key;
			return `${key} ${time}`;
		},
		reset() {
			lastDateKey = null;
		},
	};
}

/** Prepends the prefix to a metric line (`<prefix> · text`); returns the text untouched when null. */
export function withStamp(text: string, prefix: string | null): string {
	return prefix === null ? text : `${prefix} · ${text}`;
}
