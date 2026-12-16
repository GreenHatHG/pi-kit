import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMockRuntime } from "./helpers/mockPi.js";
import { nudgeMessages } from "./helpers/setup.js";

beforeEach(() => {
	vi.useFakeTimers();
	vi.resetModules();
});
afterEach(() => {
	vi.useRealTimers();
});

/**
 * Cross-handler composition at the agent_before_settle boundary: a handler registered BEFORE the
 * watchdog's books the turn (like a verification gate scheduling its demand), and the watchdog must
 * honor that instead of stacking a check on the booked turn.
 */
async function setupWithPriorHandler(prior: (event: any, ctx: any) => Promise<any>) {
	const rt = createMockRuntime();
	rt.pi.on("agent_before_settle", prior);
	await rt.newPlugin();
	return rt;
}

async function startAndSettle(rt: ReturnType<typeof createMockRuntime>) {
	rt.sessionEntries.length = 0;
	await rt.commands.get("watchdog").handler("timeout=1", rt.ctx);
	await rt.emit("agent_start");
	const settled = rt.settleAfterRun({ role: "assistant", content: [], stopReason: "stop" });
	await vi.advanceTimersByTimeAsync(1300);
	return settled;
}

it("a prior handler's booked continuation suppresses the nudge at the same boundary", async () => {
	const rt = await setupWithPriorHandler(async (event: any) => ({
		entries: [
			...event.entries,
			{ type: "custom_message", customType: "prior-demand", content: "run verification", display: true },
		],
		continue: true,
	}));
	await startAndSettle(rt);
	expect(nudgeMessages(rt)).toHaveLength(0); // no check stacked on the booked turn
	expect(rt.sentMessages).toContain("run verification"); // the booking survived composition
});

it("without a prior continuation the boundary still nudges (composition baseline)", async () => {
	const rt = await setupWithPriorHandler(async () => undefined);
	await startAndSettle(rt);
	expect(nudgeMessages(rt)).toHaveLength(1); // the watchdog's own nudge
});

it("a prior continuation does not stop an open decision window from closing", async () => {
	let call = 0;
	const rt = await setupWithPriorHandler(async (event: any) => {
		call += 1;
		// book only at the closing boundary, so the first boundary still opens a check window
		if (call < 2) return undefined;
		return {
			entries: [
				...event.entries,
				{ type: "custom_message", customType: "prior-demand", content: "run verification", display: true },
			],
			continue: true,
		};
	});
	await startAndSettle(rt);
	expect(nudgeMessages(rt)).toHaveLength(1); // the check opened as usual

	// the model answers "continue"; at the closing boundary a prior handler also booked the turn.
	// An answered check closes without a fold marker (only error/empty outcomes leave one).
	await rt.settleAfterRun();
	expect(rt.customMessages.some((m) => m.customType === "pi-watchdog:continuation")).toBe(true); // work turn granted
	expect(rt.customMessages.some((m) => m.customType === "prior-demand")).toBe(true); // booking survived
});
