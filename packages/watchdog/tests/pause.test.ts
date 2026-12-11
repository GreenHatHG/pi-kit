import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { continuationText as nudge } from "../src/constants.ts";
import { nudgeMessages, setup } from "./helpers/setup.js";

beforeEach(() => {
	vi.useFakeTimers();
	vi.resetModules();
});
afterEach(() => {
	vi.useRealTimers();
});

// v3.1 cadence: the countdown runs INSIDE the settle boundary — one settle call includes the whole
// idle wait. A pause is "the poll loop holds the deadline while text/keys are active" (bounded by
// MAX_HOLD_MS): the pause condition is set before settling, and the nudge fires inside the same
// settle as soon as the pause clears.

it("editor text during the countdown → the loop holds past the timeout; after clearing, the nudge still fires", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=1 message=typing test", rt.ctx);

	// The run ends with the editor full: the boundary loop must hold, not fire at 1s.
	rt.state.editorText = "typing a bit";
	const counting = rt.settleAfterRun();
	await vi.advanceTimersByTimeAsync(2000);
	expect(nudgeMessages(rt)).toHaveLength(0); // still holding: deadline shifted, nothing fired

	rt.state.editorText = "";
	await counting; // text cleared → the next poll fires
	expect(nudgeMessages(rt)).toHaveLength(1);
	await rt.settleAfterRun(); // decision turn ends → continue message
	expect(rt.sentMessages.at(-1)).toBe(nudge("typing test"));

	await rt.settleAfterRun();
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});

it("editor already has text at the boundary → held from the first poll; after clearing, it fires", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=1 message=input test2", rt.ctx);
	rt.state.editorText = "still clearing text";

	const counting = rt.settleAfterRun();
	await vi.advanceTimersByTimeAsync(1500);
	expect(nudgeMessages(rt)).toHaveLength(0); // held from the start

	rt.state.editorText = "";
	await counting;
	expect(nudgeMessages(rt)).toHaveLength(1);
	await rt.settleAfterRun(); // decision turn ends → continue message
	expect(rt.sentMessages.at(-1)).toBe(nudge("input test2"));

	await rt.settleAfterRun();
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});

it("a key press during the countdown → the loop holds while keys are fresh; past the grace it fires", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=1 message=key test", rt.ctx);

	const counting = rt.settleAfterRun();
	rt.pressKey();
	await vi.advanceTimersByTimeAsync(1200); // inside the 2s activity grace
	expect(nudgeMessages(rt)).toHaveLength(0); // holding

	await counting; // keys stop, the grace passes → the loop fires
	expect(nudgeMessages(rt)).toHaveLength(1);
	await rt.settleAfterRun(); // decision turn ends → continue message
	expect(rt.sentMessages.at(-1)).toBe(nudge("key test"));

	await rt.settleAfterRun();
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});

it("a key press just before the settle → the loop holds, then fires after the grace", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=1 message=key test2", rt.ctx);
	rt.pressKey();

	const counting = rt.settleAfterRun();
	await vi.advanceTimersByTimeAsync(1500);
	expect(nudgeMessages(rt)).toHaveLength(0); // within the 2s grace, holding

	await counting;
	expect(nudgeMessages(rt)).toHaveLength(1);
	await rt.settleAfterRun();
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});

it("an editor left open past MAX_HOLD does not pin the session busy: the loop gives the spell up", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=1 message=hold cap", rt.ctx);

	rt.state.editorText = "left open forever";
	const counting = rt.settleAfterRun();
	// MAX_HOLD_MS is 60s: drive past it and the loop must bail (no nudge, session settles).
	await vi.advanceTimersByTimeAsync(61_500);
	await counting;
	expect(nudgeMessages(rt)).toHaveLength(0); // gave up

	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});
