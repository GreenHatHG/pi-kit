import { expect, test } from "vitest";
import {
	computeRateUsdPerM,
	createStampFormatter,
	formatDone,
	formatDuration,
	formatNumber,
	formatTick,
	withStamp,
} from "../src/format-utils.ts";

// formatTick: compact format shown while working
test("formatTick renders whole seconds", () => {
	expect(formatTick(0)).toBe("0s");
	expect(formatTick(999)).toBe("0s");
	expect(formatTick(1000)).toBe("1s");
	expect(formatTick(59_000)).toBe("59s");
	expect(formatTick(59_999)).toBe("59s");
});

test("formatTick renders minutes and seconds", () => {
	expect(formatTick(60_000)).toBe("1m");
	expect(formatTick(61_000)).toBe("1m 1s");
	expect(formatTick(600_000)).toBe("10m");
	expect(formatTick(605_000)).toBe("10m 5s");
});

// formatDone: precise one-decimal format at settlement
test("formatDone renders seconds below a minute", () => {
	expect(formatDone(0)).toBe("0.0s");
	expect(formatDone(12_345)).toBe("12.3s");
	expect(formatDone(59_000)).toBe("59.0s");
});

test("formatDone renders minutes with decimal seconds", () => {
	expect(formatDone(60_000)).toBe("1m 0.0s");
	expect(formatDone(83_000)).toBe("1m 23.0s");
});

test("formatNumber uses compact token units", () => {
	expect(formatNumber(567)).toBe("567");
	expect(formatNumber(1_234)).toBe("1.2K");
	expect(formatNumber(2_000_000)).toBe("2M");
});

test("formatDuration pairs a lone unit with the next smaller one", () => {
	expect(formatDuration(2.3)).toBe("2.3s");
	expect(formatDuration(60)).toBe("1m 0s");
	expect(formatDuration(30 * 24 * 60 * 60)).toBe("1mo 0d");
});

test("computeRateUsdPerM rejects unusable costs and zero-token totals", () => {
	expect(computeRateUsdPerM(null, 100)).toBeNull();
	expect(computeRateUsdPerM(-1, 100)).toBeNull();
	expect(computeRateUsdPerM(1, 0)).toBeNull();
	expect(computeRateUsdPerM(1.25, 500_000)).toBe(2.5);
});

test("createStampFormatter includes the date only when the day changes", () => {
	const formatter = createStampFormatter();
	expect(formatter.stamp(new Date(2026, 5, 5, 14, 32, 5).getTime())).toBe("2026-06-05 14:32:05");
	expect(formatter.stamp(new Date(2026, 5, 5, 23, 59, 59).getTime())).toBe("23:59:59");
	expect(formatter.stamp(new Date(2026, 5, 6, 0, 0, 1).getTime())).toBe("2026-06-06 00:00:01");
	// Invalid times return null and do not advance the remembered date.
	expect(formatter.stamp(Number.NaN)).toBeNull();
	expect(formatter.stamp(null)).toBeNull();
	expect(formatter.stamp(new Date(2026, 5, 6, 8, 0, 0).getTime())).toBe("08:00:00");
});

test("createStampFormatter reset makes the next stamp carry the full date", () => {
	const formatter = createStampFormatter();
	const ms = new Date(2026, 5, 5, 14, 32, 5).getTime();
	expect(formatter.stamp(ms)).toBe("2026-06-05 14:32:05");
	expect(formatter.stamp(ms)).toBe("14:32:05");
	formatter.reset();
	expect(formatter.stamp(ms)).toBe("2026-06-05 14:32:05");
});

test("withStamp joins the prefix with ·, and passes text through when null", () => {
	expect(withStamp("TPS 1.0 tok/s", "2026-06-05 14:32:05")).toBe("2026-06-05 14:32:05 · TPS 1.0 tok/s");
	expect(withStamp("TPS 1.0 tok/s", null)).toBe("TPS 1.0 tok/s");
});
