import { describe, expect, it } from "vitest";
import {
	DEFAULT_MAXCALL,
	DEFAULT_MAXREP,
	DEFAULT_MAXRUN_MINUTES,
	loopText,
	overrunText,
	readKitConfig,
	toolLoopText,
} from "../src/config";

const kitPi = (piKit: unknown) => ({ getSettings: () => ({ piKit }) });

describe("readKitConfig", () => {
	it("missing section gives defaults", () => {
		expect(readKitConfig(kitPi(undefined))).toEqual({
			maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
			maxrep: DEFAULT_MAXREP,
			maxcall: DEFAULT_MAXCALL,
		});
		expect(readKitConfig(kitPi({}))).toEqual({
			maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
			maxrep: DEFAULT_MAXREP,
			maxcall: DEFAULT_MAXCALL,
		});
	});

	it("valid fields override defaults; 0 keeps the disable value", () => {
		const c = readKitConfig(kitPi({ runlimit: { maxrunMinutes: 15, maxrep: 0, maxcall: 2 } }));
		expect(c.maxrunMinutes).toBe(15);
		expect(c.maxrep).toBe(0);
		expect(c.maxcall).toBe(2);
	});

	it("message passes through when set", () => {
		const c = readKitConfig(kitPi({ runlimit: { message: "focus on the diff" } }));
		expect(c.message).toBe("focus on the diff");
	});

	it("wrong-typed or negative fields fall back per field, never throw", () => {
		const c = readKitConfig(kitPi({ runlimit: { maxrunMinutes: "30", maxrep: -5, maxcall: 1.9 } }));
		expect(c.maxrunMinutes).toBe(DEFAULT_MAXRUN_MINUTES);
		expect(c.maxrep).toBe(DEFAULT_MAXREP);
		expect(c.maxcall).toBe(1); // valid positive number: floored
	});

	it("malformed piKit shapes fall back to defaults", () => {
		expect(readKitConfig(kitPi({ runlimit: "x" }))).toEqual({
			maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
			maxrep: DEFAULT_MAXREP,
			maxcall: DEFAULT_MAXCALL,
		});
		expect(
			readKitConfig({
				getSettings: () => {
					throw new Error("boom");
				},
			}),
		).toEqual({
			maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
			maxrep: DEFAULT_MAXREP,
			maxcall: DEFAULT_MAXCALL,
		});
	});
});

describe("loopText", () => {
	it("names the repeat count and demands a hypothesis checkpoint", () => {
		const t = loopText(6);
		expect(t).toContain("6 times");
		expect(t).toContain("hypothesis");
		expect(t).toContain("[Automated thinking-loop breaker");
	});

	it("appends the extra order when given", () => {
		expect(loopText(6, "focus")).toContain("Task instruction: focus");
	});
});

describe("toolLoopText", () => {
	it("names the tool, the run length, and demands an approach change", () => {
		const t = toolLoopText("get_search_content", 4);
		expect(t).toContain("4 consecutive identical");
		expect(t).toContain('"get_search_content"');
		expect(t).toContain("Do not call it again");
		expect(t).toContain("[Automated tool-call-loop breaker");
	});

	it("appends the extra order when given", () => {
		expect(toolLoopText("bash", 4, "focus")).toContain("Task instruction: focus");
	});
});

describe("overrunText", () => {
	it("names elapsed and limit minutes and demands a hypothesis", () => {
		const t = overrunText(22, 20);
		expect(t).toContain("22 minutes");
		expect(t).toContain("limit 20");
		expect(t).toContain("hypothesis");
		expect(t).toContain("[Automated run-overrun");
	});

	it("appends the extra order when given", () => {
		expect(overrunText(22, 20, "focus")).toContain("Task instruction: focus");
	});
});
