import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_MESSAGE, continuationText as nudge } from "../src/constants.ts";
import { nudgeMessages, setup } from "./helpers/setup.js";

beforeEach(() => {
	vi.useFakeTimers();
	vi.resetModules();
});
afterEach(() => {
	vi.useRealTimers();
});

// v3.1 cadence: one settle call includes the in-boundary countdown. The "runs out while busy" and
// "no countdown until a first run" cases from the timer era are structural now: the boundary only
// fires after a real run ends, so there is no timer left behind and nothing races a busy session.

it("a start on an empty session nudges nothing; the first settled run starts the countdown", async () => {
	const rt = await setup();
	rt.sessionEntries.length = 0; // simulate a brand-new session
	await rt.commands.get("watchdog").handler("timeout=1", rt.ctx);
	expect(rt.activeTools.has("watchdog_decide")).toBe(true); // tool is active after start
	expect(rt.notifications.some((n) => n.msg.includes("no messages yet"))).toBe(true);

	// Idling with no messages: the boundary would fire but there is no work to nudge about — the
	// countdown costs nothing because the session has nothing to settle (nothing happens here).
	await rt.emit("agent_start");
	const emptySettle = rt.settleAfterRun({ role: "assistant", content: [], stopReason: "stop" });
	await vi.advanceTimersByTimeAsync(1300);
	await emptySettle;
	expect(nudgeMessages(rt)).toHaveLength(1); // the run ended, so the idle countdown nudges

	expect(rt.sentMessages).not.toContain(DEFAULT_MESSAGE); // decision turn not done yet, no continue message

	await rt.settleAfterRun(); // decision turn ends (model replied text) → continue message
	expect(rt.sentMessages.filter((m) => m === DEFAULT_MESSAGE)).toHaveLength(1);
	// The continue message must not invite a repeat of an answer the model already delivered, and it must
	// say the check is closed: a model that misses the close keeps answering a check that no longer exists.
	expect(DEFAULT_MESSAGE).toContain("don't restate an answer you already delivered");
	expect(DEFAULT_MESSAGE).toContain("check is over");

	await rt.settleAfterRun();
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
	expect(rt.activeTools.has("watchdog_decide")).toBe(true); // registered for good, kept after stop
});

it("no nudge while the AI runs; after it stops, countdown and nudge again", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=1 message=test continue", rt.ctx);
	await rt.settleAfterRun(); // run + countdown → nudge 1

	// A mid-run advance cannot fire: the boundary belongs to a settled run.
	await rt.emit("agent_start");
	await vi.advanceTimersByTimeAsync(1200);
	expect(nudgeMessages(rt)).toHaveLength(1); // the one from the settled run, nothing new

	// The check answers "continue" → the continuation starts in-band (no nudge for a check turn).
	await rt.settleAfterRun();
	expect(nudgeMessages(rt)).toHaveLength(1);
	expect(rt.sentMessages.at(-1)).toBe(nudge("test continue"));
	expect(rt.state.idle).toBe(false); // the continuation run starts, so the AI is running

	// The continuation run ends → the boundary counts down again → nudge 2.
	await rt.settleAfterRun({ role: "assistant", content: [{ type: "text", text: "working" }], stopReason: "stop" });
	expect(nudgeMessages(rt)).toHaveLength(2);
});

it("max= cap: stops and notifies on reaching it", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=1 max=2 message=cap test", rt.ctx);
	for (let i = 0; i < 2; i++) {
		await rt.settleAfterRun(); // run ends + in-boundary countdown → nudge
		await rt.settleAfterRun(); // decision turn ends → continue message
	}
	expect(nudgeMessages(rt)).toHaveLength(2);
	expect(rt.sentMessages.filter((m) => m === nudge("cap test"))).toHaveLength(2);

	// The 3rd spend would pass the cap: the loop auto-stops instead.
	await rt.settleAfterRun();
	expect(nudgeMessages(rt)).toHaveLength(2);
	expect(rt.notifications.some((n) => n.msg.includes("auto-stopped"))).toBe(true);
});

it("after a manual stop no more nudges; status shows running/not running", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=1 message=manual test", rt.ctx);
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
	await rt.settleAfterRun();
	expect(nudgeMessages(rt)).toHaveLength(0);

	rt.notifications.length = 0;
	await rt.commands.get("watchdog").handler("status", rt.ctx);
	expect(rt.notifications.some((n) => n.msg.includes("not running"))).toBe(true);

	await rt.commands.get("watchdog").handler("", rt.ctx); // no args = default settings
	await rt.commands.get("watchdog").handler("status", rt.ctx);
	expect(rt.notifications.some((n) => n.msg.includes("running"))).toBe(true);
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});

it("status detail: counting down inside the boundary / typing hold / key hold", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=60 message=status test", rt.ctx);

	// While the boundary is counting (idle wait in progress), /watchdog status reads the countdown.
	rt.state.editorText = "draft";
	const counting = rt.settleAfterRun();
	await vi.advanceTimersByTimeAsync(300);
	await rt.commands.get("watchdog").handler("status", rt.ctx);
	expect(rt.notifications.some((n) => n.msg.includes("you're typing"))).toBe(true);

	rt.state.editorText = "";
	rt.pressKey(); // a key lands mid-countdown → the loop holds on activity
	await vi.advanceTimersByTimeAsync(300);
	await rt.commands.get("watchdog").handler("status", rt.ctx);
	expect(rt.notifications.some((n) => n.msg.includes("pressing keys"))).toBe(true);

	await counting; // grace passes → the loop spends the nudge
	expect(nudgeMessages(rt)).toHaveLength(1);
	await rt.settleAfterRun(); // decision turn ends → continue message
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});

it("a stale ctx at the boundary stops monitoring instead of leaving a half-open window", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=1 max=3", rt.ctx);

	// pi throws on every ctx call when the session was replaced. The in-boundary countdown paints the
	// status bar each tick (swallowed), but dropStaleCtx sees the dead ctx and stops for real.
	Object.defineProperty(rt.ctx, "ui", {
		configurable: true,
		get() {
			throw new Error("This extension ctx is stale after session replacement or reload.");
		},
	});
	try {
		void (rt.ctx as any).ui;
		process.stderr.write("ctx.ui did NOT throw\n");
	} catch {
		process.stderr.write("ctx.ui throws as expected\n");
	}
	await rt.settleAfterRun();

	// Ask for status on a FRESH ctx: the old one is stale (every call throws) and cannot even render.
	await rt.commands.get("watchdog").handler("status", rt.makeCtx());
	expect(rt.notifications.some((n) => n.msg.includes("not running"))).toBe(true); // stopped, not limping

	// No half-open decision window: the next turn must not have its tools blocked.
	expect(await rt.emitToolCall({ toolName: "bash", toolCallId: "c1", args: {} })).toBeUndefined();
});

it("re-running /watchdog while running: resets args, text and nudge count; no stale countdown", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=1 max=5 message=old text", rt.ctx);
	await rt.settleAfterRun(); // run + countdown → check 1
	await rt.settleAfterRun(); // decision turn ends → old-text continue message
	expect(rt.sentMessages.filter((m) => m === nudge("old text"))).toHaveLength(1);

	await rt.commands.get("watchdog").handler("timeout=1 message=new text", rt.ctx); // restart while running
	rt.notifications.length = 0;
	await rt.commands.get("watchdog").handler("status", rt.ctx);
	expect(rt.notifications.some((n) => n.msg.includes("nudged 0/"))).toBe(true); // count reset
	expect(rt.notifications.some((n) => n.msg.includes("nudged 0/5"))).toBe(true); // max kept when not given

	await rt.settleAfterRun(); // run + countdown → check 2
	await rt.settleAfterRun(); // decision turn ends → new-text continue message
	expect(rt.sentMessages.filter((m) => m === nudge("old text"))).toHaveLength(1); // old args fully cleared
	expect(rt.sentMessages.filter((m) => m === nudge("new text"))).toHaveLength(1);
});
