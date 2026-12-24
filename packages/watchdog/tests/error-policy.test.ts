import { type AgentDirEnv, useAgentDir, writePiKitSection } from "pi-kit-config/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DECISION_ENTRY_TYPE } from "../src/constants.ts";
import { createMockRuntime } from "./helpers/mockPi.js";
import { continuationMessages, nudgeMessages, setup } from "./helpers/setup.js";

beforeEach(() => {
	vi.useFakeTimers();
	vi.resetModules();
});
afterEach(() => {
	vi.useRealTimers();
	dirEnv?.restore();
	dirEnv = undefined;
});

let dirEnv: AgentDirEnv | undefined;

/** A fresh global-settings channel for the current test (piKit.watchdog can be written to it). */
function useWatchdogAgentDir(): AgentDirEnv {
	dirEnv ??= useAgentDir({});
	return dirEnv;
}

const cards = (rt: { entries: { customType: string; data: any }[] }) =>
	rt.entries.filter((e) => e.customType === DECISION_ENTRY_TYPE).map((e) => e.data as any);

/** A work run that died on a provider error (no watchdog exchange happened in it). */
const errorRun = { role: "assistant", content: [], stopReason: "error", errorMessage: "boom: connection reset" };

/**
 * Register a fake recovery plugin that runs its boundary handler BEFORE the watchdog, like
 * pi-retry must in settings order. It books a continuation exactly when the projected newest
 * row is an error — pi-retry's armed-retry shape.
 */
function bookRecoveryOnError(rt: Awaited<ReturnType<typeof setup>>) {
	rt.pi.on("agent_before_settle", async () => {
		const last = [...rt.sessionEntries].reverse().find((e: any) => e?.message?.role === "assistant");
		if (last?.message?.stopReason !== "error") return undefined;
		return { continue: true };
	});
}

it("default policy (no piKit section): a work run killed by a provider error is nudged by the boundary countdown", async () => {
	const rt = await setup();
	await rt.commands.get("watchdog").handler("timeout=1 max=3 message=retry test", rt.ctx);
	await rt.emit("session_start", { reason: "startup" });

	await rt.settleAfterRun(errorRun);

	expect(nudgeMessages(rt)).toHaveLength(1);
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});

it("piKit.watchdog.onError=stop: the error settles terminal — no nudge, no continuation", async () => {
	const rt = await setup();
	writePiKitSection(useWatchdogAgentDir(), "watchdog", { onError: "stop" });
	await rt.commands.get("watchdog").handler("timeout=1 max=3 message=stop test", rt.ctx);
	await rt.emit("session_start", { reason: "startup" });

	await rt.settleAfterRun(errorRun);

	expect(nudgeMessages(rt)).toHaveLength(0);
	expect(continuationMessages(rt)).toHaveLength(0);
	expect(rt.notifications.some((n) => n.msg.includes("onError=stop"))).toBe(true);
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});

it("onError=stop with an open check: recovery exhaustion closes the window as failed, never as a continuation", async () => {
	const rt = await setup();
	writePiKitSection(useWatchdogAgentDir(), "watchdog", { onError: "stop" });
	await rt.commands.get("watchdog").handler("timeout=1 max=3 message=stop test", rt.ctx);
	await rt.emit("session_start", { reason: "startup" });
	await rt.settleAfterRun(); // run + countdown → check 1

	// The check turn dies on a provider error; the watchdog records it and settles.
	await rt.emitMessageEnd(errorRun);
	await rt.emit("agent_end", { messages: [errorRun] });
	rt.state.idle = true;
	await rt.emit("agent_settled");
	expect(cards(rt)[0]).toMatchObject({ outcome: "failed" });

	// The next work run also dies and nobody retries: terminal, no further nudge.
	await rt.settleAfterRun(errorRun);
	expect(nudgeMessages(rt)).toHaveLength(1);
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});

it("a booked retry from an earlier handler survives the boundary; the failed check still closes as bookkeeping", async () => {
	// Handler order is registration order: like pi-retry in settings order, the recovery plugin
	// must register BEFORE the watchdog loads, or its booking is invisible to the guard.
	const rt = createMockRuntime();
	bookRecoveryOnError(rt);
	await rt.newPlugin();
	await rt.commands.get("watchdog").handler("timeout=1 max=3 message=booked test", rt.ctx);
	await rt.emit("session_start", { reason: "startup" });
	await rt.settleAfterRun(); // run + countdown → check 1

	// The check turn dies on a provider error. The recovery plugin books the retry at this boundary;
	// the watchdog closes the failed exchange as a card (no budget spent, no work continuation).
	await rt.emitMessageEnd(errorRun);
	rt.pushMessage(errorRun); // like real pi: the failed assistant row is saved before the run ends
	await rt.emit("agent_end", { messages: [errorRun] });
	const continued = await rt.runBeforeSettle();
	expect(continued).toBe(true); // the retry booking survived composition
	expect(cards(rt).map((c: any) => c.outcome)).toEqual(["failed"]);
	expect(nudgeMessages(rt)).toHaveLength(1); // the check-1 nudge only; the boundary spent nothing
	expect(continuationMessages(rt)).toHaveLength(0);

	// Another error run, booked again by the recovery plugin: still no nudge stacked on it.
	await rt.settleAfterRun(errorRun2);
	expect(cards(rt).map((c: any) => c.outcome)).toEqual(["failed"]);
	expect(nudgeMessages(rt)).toHaveLength(1);
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});

const errorRun2 = { ...errorRun, errorMessage: "boom again: connection reset" };

it("an unusable piKit.watchdog.onError value warns and falls back to nudge", async () => {
	const rt = await setup();
	writePiKitSection(useWatchdogAgentDir(), "watchdog", { onError: "retry" });
	await rt.commands.get("watchdog").handler("timeout=1 max=3 message=fallback test", rt.ctx);
	await rt.emit("session_start", { reason: "startup" });
	expect(rt.notifications.some((n) => n.msg.includes('not "nudge" or "stop"'))).toBe(true);

	await rt.settleAfterRun(errorRun);
	expect(nudgeMessages(rt)).toHaveLength(1);
	await rt.commands.get("watchdog").handler("stop", rt.ctx);
});
