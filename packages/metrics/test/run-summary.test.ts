import { expect, test } from "vitest";
import { composeRunSummary, createRunAccumulator, type SummaryTurn } from "../src/run-summary.ts";

/** Builds one turn filling only the fields the summary actually reads. */
function makeTurn(options: {
	input: number;
	output: number;
	tps: number | null;
	ttftMs: number | null;
	costTotal?: number | null;
	stallMs?: number;
	stallCount?: number;
}): SummaryTurn {
	const costTotal = options.costTotal ?? null;
	return {
		tokens: {
			input: options.input,
			output: options.output,
			cacheRead: 0,
			cacheWrite: 0,
			total: options.input + options.output,
		},
		timing: {
			ttftMs: options.ttftMs,
			stallMs: options.stallMs ?? 0,
			stallCount: options.stallCount ?? 0,
		},
		tps: options.tps,
		cost:
			costTotal === null
				? null
				: { input: costTotal / 2, output: costTotal / 2, cacheRead: 0, cacheWrite: 0, total: costTotal },
	};
}

test("no accumulated turn produces no summary", () => {
	expect(createRunAccumulator().summarize()).toBeNull();
});

test("multi-turn summary sums tokens, weights TPS by output, and keeps the first TTFT", () => {
	const accumulator = createRunAccumulator();
	accumulator.add(makeTurn({ input: 12_000, output: 3_000, tps: 60, ttftMs: 1_200 }));
	accumulator.add(makeTurn({ input: 14_000, output: 3_900, tps: 65, ttftMs: 900 }));

	const summary = accumulator.summarize();
	expect(summary).not.toBeNull();
	expect(summary!.turns).toBe(2);
	expect(summary!.tokens).toEqual({ input: 26_000, output: 6_900, cacheRead: 0, cacheWrite: 0, total: 32_900 });
	expect(summary!.ttftMs).toBe(1_200);
	// 3000/60 + 3900/65 = 110s, so 6900 / 110 ≈ 62.7
	expect(summary!.tps).toBe(62.7);
});

test("turns without a measurable TPS still count toward tokens and stalls", () => {
	const accumulator = createRunAccumulator();
	accumulator.add(makeTurn({ input: 500, output: 100, tps: null, ttftMs: 800 }));
	accumulator.add(makeTurn({ input: 1_000, output: 1_000, tps: 50, ttftMs: 700, stallMs: 500, stallCount: 1 }));

	const summary = accumulator.summarize();
	expect(summary).not.toBeNull();
	expect(summary!.tokens).toEqual({ input: 1_500, output: 1_100, cacheRead: 0, cacheWrite: 0, total: 2_600 });
	expect(summary!.tps).toBe(50);
	expect(summary!.stallMs).toBe(500);
	expect(summary!.stallCount).toBe(1);
});

test("the rate folds the billed amount when present and falls back to list price", () => {
	const billed = createRunAccumulator();
	billed.add(makeTurn({ input: 400_000, output: 100_000, tps: 80, ttftMs: 500, costTotal: 9 }), 2);
	expect(billed.summarize()!.rateUsdPerMTokens).toBe(4);

	const listPrice = createRunAccumulator();
	listPrice.add(makeTurn({ input: 400_000, output: 100_000, tps: 80, ttftMs: 500, costTotal: 9 }));
	expect(listPrice.summarize()!.rateUsdPerMTokens).toBe(18);
});

test("the summary line contains duration and every metric, and hides the duration when missing", () => {
	const accumulator = createRunAccumulator();
	accumulator.add(makeTurn({ input: 26_000, output: 6_900, tps: 62.4, ttftMs: 1_200, costTotal: 20 }), 0.42);

	const summary = accumulator.summarize()!;
	const line = composeRunSummary(summary, 134_300);
	expect(line).toMatch(/TPS 62\.4 tok\/s/);
	expect(line).toMatch(/TTFT 1\.2s/);
	expect(line).toMatch(/in 26K/);
	expect(line).toMatch(/out 6\.9K/);
	expect(line).toMatch(/2m 14\.3s/);
	// 0.42 USD billed / 32.9K tokens ≈ 12.77 USD per million.
	expect(line).toMatch(/\$12\.77\/M/);

	expect(composeRunSummary(summary, null)).not.toMatch(/2m 14\.3s/);
});

test("the summary line shows since-load time only when positive", () => {
	const accumulator = createRunAccumulator();
	accumulator.add(makeTurn({ input: 26_000, output: 6_900, tps: 62.4, ttftMs: 1_200, costTotal: 20 }), 0.42);

	const summary = accumulator.summarize()!;
	expect(composeRunSummary(summary, 134_300, 5_000_000)).toMatch(/since load 1h 23m/);

	expect(composeRunSummary(summary, 134_300)).not.toMatch(/since load/);
	expect(composeRunSummary(summary, 134_300, 0)).not.toMatch(/since load/);
	expect(composeRunSummary(summary, 134_300, null)).not.toMatch(/since load/);
});

test("the summary line honors a passed date-time prefix", () => {
	const accumulator = createRunAccumulator();
	accumulator.add(makeTurn({ input: 26_000, output: 6_900, tps: 62.4, ttftMs: 1_200, costTotal: 20 }), 0.42);
	const summary = accumulator.summarize()!;

	const prefix = "2026-06-05 14:32:05";
	expect(composeRunSummary(summary, 134_300, null, prefix)).toBe(`${prefix} · ${composeRunSummary(summary, 134_300)}`);
	expect(composeRunSummary(summary, 134_300)).not.toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} · /);
});
