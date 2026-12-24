import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentDir } from "pi-kit-config";
import { useAgentDir } from "pi-kit-config/testing";
import {
	DEFAULT_MAXCALL,
	DEFAULT_MAXREP,
	DEFAULT_MAXRUN_MINUTES,
	loopText,
	overrunText,
	readKitConfig,
	toolLoopText,
} from "../src/config";

let restoreAgentDir: (() => void) | undefined;

afterEach(() => {
	restoreAgentDir?.();
	restoreAgentDir = undefined;
});

/** Point the global-settings channel at a temp settings.json with this piKit.runlimit section. */
function useRunlimit(runlimit: unknown): void {
	restoreAgentDir = useAgentDir({ runlimit }).restore;
}

describe("readKitConfig", () => {
	it("missing section gives defaults", () => {
		useRunlimit(undefined);
		expect(readKitConfig()).toEqual({
			maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
			maxrep: DEFAULT_MAXREP,
			maxcall: DEFAULT_MAXCALL,
		});
		useRunlimit({});
		expect(readKitConfig()).toEqual({
			maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
			maxrep: DEFAULT_MAXREP,
			maxcall: DEFAULT_MAXCALL,
		});
	});

	it("valid fields override defaults; 0 keeps the disable value", () => {
		useRunlimit({ maxrunMinutes: 15, maxrep: 0, maxcall: 2 });
		const c = readKitConfig();
		expect(c.maxrunMinutes).toBe(15);
		expect(c.maxrep).toBe(0);
		expect(c.maxcall).toBe(2);
	});

	it("message passes through when set", () => {
		useRunlimit({ message: "focus on the diff" });
		const c = readKitConfig();
		expect(c.message).toBe("focus on the diff");
	});

	it("wrong-typed or negative fields fall back per field, never throw", () => {
		useRunlimit({ maxrunMinutes: "30", maxrep: -5, maxcall: 1.9 });
		const c = readKitConfig();
		expect(c.maxrunMinutes).toBe(DEFAULT_MAXRUN_MINUTES);
		expect(c.maxrep).toBe(DEFAULT_MAXREP);
		expect(c.maxcall).toBe(1); // valid positive number: floored
	});

	it("malformed section or file falls back to defaults", () => {
		useRunlimit("x");
		expect(readKitConfig()).toEqual({
			maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
			maxrep: DEFAULT_MAXREP,
			maxcall: DEFAULT_MAXCALL,
		});
		writeFileSync(join(agentDir(), "settings.json"), "{not json");
		expect(readKitConfig()).toEqual({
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
