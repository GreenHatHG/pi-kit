/**
 * Sub-agent preset flags: every mode's pane must exclude pi's whole-file write (its full-file
 * payload is the documented failure magnet) — the deliverable is built with deliverable_append
 * and fixed with edit. Verification additionally pins its own tool allowlist.
 */
import { describe, expect, test } from "vitest";
import { WATCHDOG_TOOL } from "../src/completion/profile";
import { VERIFICATION_TOOLS, verificationPresetFlags, webResearchPresetFlags } from "../src/modes/presets";
import { taskMode } from "../src/modes/types";

describe("verification preset flags", () => {
	test("the allowlist has no write: report is built by deliverable_append, fixed by edit", () => {
		expect(VERIFICATION_TOOLS).not.toContain("write");
		expect(VERIFICATION_TOOLS).toContain("deliverable_append");
		expect(VERIFICATION_TOOLS).toContain("edit");
	});

	test("write is explicitly excluded from the pane's tool set (watchdog path)", () => {
		const flags = verificationPresetFlags(true);
		const xt = flags.indexOf("--exclude-tools");
		expect(xt).toBeGreaterThanOrEqual(0);
		expect(flags[xt + 1]).toContain("write");
	});

	test("write is excluded on the -p fallback path too (no watchdog flag there)", () => {
		const flags = verificationPresetFlags(false);
		expect(flags).not.toContain(WATCHDOG_TOOL);
		const xt = flags.indexOf("--exclude-tools");
		expect(xt).toBeGreaterThanOrEqual(0);
		expect(flags[xt + 1]).toContain("write");
	});
});

describe("web-research preset flags", () => {
	test("write is excluded: the deliverable is built with deliverable_append", () => {
		const flags = webResearchPresetFlags();
		const xt = flags.indexOf("--exclude-tools");
		expect(xt).toBeGreaterThanOrEqual(0);
		expect(flags[xt + 1]).toContain("write");
	});
});

describe("task preset flags", () => {
	test("write is excluded: the deliverable is built with deliverable_append", () => {
		const flags = taskMode.presetFlags(true);
		const xt = flags.indexOf("--exclude-tools");
		expect(xt).toBeGreaterThanOrEqual(0);
		expect(flags[xt + 1]).toContain("write");
	});
});
