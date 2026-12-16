import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { createStampFormatter } from "../src/format-utils.ts";
import tpsExtension from "../src/tps.ts";
import type { ElapsedTracker } from "../src/turn-elapsed.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Fake Pi: records registered handlers, appended session entries, and sent notices. */
function createFakePi() {
	const handlers = new Map<string, Handler[]>();
	const entries: Array<{ customType: string; data: unknown }> = [];
	const notices: string[] = [];
	const pi = {
		on(event: string, handler: Handler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		appendEntry(customType: string, data?: unknown) {
			entries.push({ customType, data });
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true,
		ui: {
			notify(message: string) {
				notices.push(message);
			},
			setWorkingMessage() {},
		},
		// session_tree / session_start replay the current branch; an empty branch is enough here.
		sessionManager: {
			getBranch() {
				return [] as unknown[];
			},
		},
	};
	return { pi, ctx, handlers, entries, notices };
}

function emit(handlers: Map<string, Handler[]>, event: string, payload: unknown, ctx: unknown): void {
	for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
}

function assistantMessage(output: number) {
	return {
		role: "assistant",
		provider: "test-provider",
		model: "test-model",
		usage: {
			input: 100,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 100 + output,
			cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
		},
	};
}

/** Fake run clock: returns fixed settlement data and records whether it was reset. */
function createFakeTracker(elapsedMs: number): { tracker: ElapsedTracker; wasReset: () => boolean } {
	let reset = false;
	const tracker: ElapsedTracker = {
		startRun() {},
		runElapsed() {
			return elapsedMs;
		},
		startTurn() {},
		endTurn() {},
		currentRun() {
			return { elapsedMs, turns: 2 };
		},
		resetRun() {
			reset = true;
		},
		clearTurn() {},
	};
	return { tracker, wasReset: () => reset };
}

/** Runs one full assistant turn: start, two assistant messages, end. */
function completeTurn(handlers: Map<string, Handler[]>, ctx: unknown, turnIndex: number): void {
	emit(handlers, "turn_start", { type: "turn_start", turnIndex, timestamp: Date.now() }, ctx);
	for (let index = 0; index < 2; index++) {
		const message = assistantMessage(6);
		emit(handlers, "message_start", { type: "message_start", message }, ctx);
		emit(handlers, "message_update", { type: "message_update", message }, ctx);
		emit(handlers, "message_update", { type: "message_update", message }, ctx);
		emit(handlers, "message_end", { type: "message_end", message }, ctx);
	}
	emit(handlers, "turn_end", { type: "turn_end", turnIndex }, ctx);
}

test("on-stop mode stays quiet per turn and emits one summary line at settle, resetting the clock", () => {
	const { pi, ctx, handlers, notices } = createFakePi();
	const { tracker, wasReset } = createFakeTracker(12_000);
	tpsExtension(pi, { tracker });
	completeTurn(handlers, ctx, 0);
	completeTurn(handlers, ctx, 1);

	// Both turns done but nothing shown: the session area must not flood with per-turn metrics.
	expect(notices).toEqual([]);
	expect(wasReset()).toBe(false);
	emit(handlers, "agent_settled", { type: "agent_settled" }, ctx);

	expect(notices).toHaveLength(1);
	expect(notices[0]).toMatch(/in 400/);
	expect(notices[0]).toMatch(/out 24/);
	// The summary carries the same duration the spinner was showing.
	expect(notices[0]).toMatch(/12\.0s/);
	// The summary starts with the local wall-clock time of the settle moment.
	expect(notices[0]).toMatch(/^\[metrics\] \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} · /);
	expect(wasReset()).toBe(true);
});

test("each turn appends one tps session entry with the telemetry", () => {
	const { pi, ctx, handlers, entries } = createFakePi();
	tpsExtension(pi, { tracker: createFakeTracker(1_000).tracker });
	completeTurn(handlers, ctx, 0);

	const tpsEntries = entries.filter((entry) => entry.customType === "tps");
	expect(tpsEntries).toHaveLength(1);
	const data = tpsEntries[0]!.data as { model: { provider: string }; tokens: { output: number } };
	expect(data.model.provider).toBe("test-provider");
	expect(data.tokens.output).toBe(12);
});

test("the accumulator clears after a summary, so the next run starts from zero", () => {
	const { pi, ctx, handlers, notices } = createFakePi();
	tpsExtension(pi, { tracker: createFakeTracker(1_000).tracker });
	completeTurn(handlers, ctx, 0);
	emit(handlers, "agent_settled", { type: "agent_settled" }, ctx);
	completeTurn(handlers, ctx, 1);
	emit(handlers, "agent_settled", { type: "agent_settled" }, ctx);

	expect(notices).toHaveLength(2);
	expect(notices[1]).toMatch(/in 200/);
	expect(notices[1]).toMatch(/out 12/);
});

test("since-load time accumulates across runs; session_tree keeps it, session_start resets it", () => {
	const { pi, ctx, handlers, notices } = createFakePi();
	tpsExtension(pi, { tracker: createFakeTracker(12_000).tracker });

	completeTurn(handlers, ctx, 0);
	emit(handlers, "agent_settled", { type: "agent_settled" }, ctx);
	expect(notices[0]).toMatch(/since load 12\.0s/);

	completeTurn(handlers, ctx, 1);
	emit(handlers, "agent_settled", { type: "agent_settled" }, ctx);
	expect(notices[1]).toMatch(/since load 24\.0s/);

	// A branch switch does not reset: agent time already spent still counts.
	emit(handlers, "session_tree", { type: "session_tree", newLeafId: null, oldLeafId: null }, ctx);
	completeTurn(handlers, ctx, 2);
	emit(handlers, "agent_settled", { type: "agent_settled" }, ctx);
	expect(notices[2]).toMatch(/since load 36\.0s/);

	// /reload, /resume, /new reload the extension; accumulation starts from zero.
	emit(handlers, "session_start", { type: "session_start", reason: "resume" }, ctx);
	completeTurn(handlers, ctx, 3);
	emit(handlers, "agent_settled", { type: "agent_settled" }, ctx);
	expect(notices[3]).toMatch(/since load 12\.0s/);
});

test("restoring a session replays the persisted metric line with its own timestamp", async () => {
	const { pi, ctx, handlers, notices } = createFakePi();
	const atMs = Date.now();
	const telemetry = {
		model: { provider: "test-provider", modelId: "test-model" },
		tokens: { input: 100, output: 6, cacheRead: 0, cacheWrite: 0, total: 106 },
		timing: {
			ttftMs: 120,
			totalMs: 1_000,
			generationMs: 900,
			streamMs: null,
			stallMs: 0,
			stallCount: 0,
			messageCount: 1,
		},
		tps: 50,
		isPrimaryBranch: false,
		cost: null,
		rateUsdPerMTokens: null,
		timestamp: atMs,
	};
	ctx.sessionManager.getBranch = () => [{ id: "entry-1", type: "custom", customType: "tps", data: telemetry }];

	tpsExtension(pi, { tracker: createFakeTracker(0).tracker });
	emit(handlers, "session_start", { type: "session_start" }, ctx);
	// The restore notice goes out one setTimeout tick later; wait for it to land.
	await new Promise((resolve) => setTimeout(resolve, 5));

	expect(notices).toHaveLength(1);
	// session_start reset the stamp, so the restored line carries the full persisted timestamp.
	expect(notices[0]).toMatch(new RegExp(`^\\[metrics\\] ${createStampFormatter().stamp(atMs)} · `));
});

test("turns without usable output write no entry and produce no summary", () => {
	const { pi, ctx, handlers, entries, notices } = createFakePi();
	tpsExtension(pi, { tracker: createFakeTracker(1_000).tracker });
	emit(handlers, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() }, ctx);
	emit(handlers, "turn_end", { type: "turn_end", turnIndex: 0 }, ctx);
	emit(handlers, "agent_settled", { type: "agent_settled" }, ctx);

	expect(entries).toEqual([]);
	expect(notices).toEqual([]);
});

test("session_shutdown clears run state without leaking", () => {
	const { pi, ctx, handlers, notices } = createFakePi();
	tpsExtension(pi, { tracker: createFakeTracker(1_000).tracker });
	completeTurn(handlers, ctx, 0);
	emit(handlers, "session_shutdown", { type: "session_shutdown" }, { hasUI: false });
	emit(handlers, "session_shutdown", { type: "session_shutdown" }, { hasUI: false });

	expect(notices).toEqual([]);
});
