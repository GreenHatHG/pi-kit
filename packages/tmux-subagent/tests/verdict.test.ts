import { describe, expect, it } from "vitest";
import {
	buildVerdictArtifact,
	DEFAULT_MAX_ROUNDS,
	parseRoundsFlag,
	parseVerdictArtifact,
	wrapUpAction,
} from "../src/launch/verdict";

describe("parseVerdictArtifact", () => {
	it("parses a well-formed artifact", () => {
		const raw = buildVerdictArtifact("REDIRECT", "Stop using tailwind. Do X instead.");
		expect(parseVerdictArtifact(raw)).toEqual({
			verdict: "REDIRECT",
			judgment: "Stop using tailwind. Do X instead.",
		});
	});

	it("rejects a missing VERDICT line", () => {
		expect(parseVerdictArtifact("just some advice")).toBeUndefined();
	});

	it("rejects an unknown verdict word", () => {
		expect(parseVerdictArtifact("VERDICT: MAYBE\n\nadvice")).toBeUndefined();
	});

	it("rejects an empty judgment body", () => {
		expect(parseVerdictArtifact("VERDICT: PROCEED\n")).toBeUndefined();
		expect(parseVerdictArtifact("VERDICT: PROCEED\n   \n")).toBeUndefined();
	});

	it("keeps the full judgment body including internal blank lines", () => {
		const body = "line one\n\nline two";
		const parsed = parseVerdictArtifact(`VERDICT: STOP\n\n${body}`);
		expect(parsed?.judgment).toBe(body);
		expect(parsed?.verdict).toBe("STOP");
	});

	it("tolerates surrounding whitespace", () => {
		const parsed = parseVerdictArtifact("\n  VERDICT: PROCEED\n\n  advice\n");
		expect(parsed).toEqual({ verdict: "PROCEED", judgment: "advice" });
	});
});

describe("wrapUpAction", () => {
	it("nudges while both budgets last", () => {
		expect(wrapUpAction(1, 4, 0, false)).toBe("nudge");
		expect(wrapUpAction(3, 4, 2, false)).toBe("nudge");
	});

	it("forces one submit turn when either budget runs out", () => {
		expect(wrapUpAction(4, 4, 0, false)).toBe("force");
		expect(wrapUpAction(1, 4, 3, false)).toBe("force");
	});

	it("exits 98 after the forced turn also ends without a verdict", () => {
		expect(wrapUpAction(5, 4, 0, true)).toBe("exit98");
	});

	it("unlimited rounds (0) are bounded by the nudge budget only", () => {
		expect(wrapUpAction(50, 0, 2, false)).toBe("nudge");
		expect(wrapUpAction(50, 0, 3, false)).toBe("force");
	});
});

describe("parseRoundsFlag", () => {
	it("falls back to the default on missing or invalid values", () => {
		expect(parseRoundsFlag(undefined)).toBe(DEFAULT_MAX_ROUNDS);
		expect(parseRoundsFlag("abc")).toBe(DEFAULT_MAX_ROUNDS);
		expect(parseRoundsFlag("-1")).toBe(DEFAULT_MAX_ROUNDS);
	});

	it("accepts 0 as unlimited and passes positive integers through", () => {
		expect(parseRoundsFlag("0")).toBe(0);
		expect(parseRoundsFlag(" 7 ")).toBe(7);
	});
});
