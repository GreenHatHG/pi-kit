import { expect, test } from "vitest";
import { createElapsedTracker } from "../src/turn-elapsed.ts";

/** Controllable clock so timing tests never touch real time. */
function createClock(start = 0): { now: () => number; advance: (ms: number) => void } {
	let current = start;
	return {
		now: () => current,
		advance: (ms: number) => {
			current += ms;
		},
	};
}

test("a single turn settles with its turn count and elapsed time", () => {
	const clock = createClock();
	const tracker = createElapsedTracker(clock.now);
	tracker.startRun();
	clock.advance(3_400);
	tracker.startTurn();
	clock.advance(3_400);
	tracker.endTurn();
	clock.advance(1_200);

	expect(tracker.currentRun()).toEqual({ elapsedMs: 8_000, turns: 1 });
});

test("multiple turns accumulate into one run settlement", () => {
	const clock = createClock();
	const tracker = createElapsedTracker(clock.now);
	tracker.startRun();
	clock.advance(2_000);
	tracker.startTurn();
	clock.advance(2_000);
	tracker.endTurn();
	tracker.startTurn();
	clock.advance(3_000);
	tracker.endTurn();
	clock.advance(400);

	expect(tracker.currentRun()).toEqual({ elapsedMs: 7_400, turns: 2 });
});

test("a new user message starts a new run and resets the turn count", () => {
	const clock = createClock();
	const tracker = createElapsedTracker(clock.now);
	tracker.startRun();
	tracker.startTurn();
	clock.advance(1_000);
	tracker.endTurn();
	tracker.startTurn();
	clock.advance(1_000);
	tracker.endTurn();
	// The previous run settles and resets at agent_settled.
	expect(tracker.currentRun()).toEqual({ elapsedMs: 2_000, turns: 2 });
	tracker.resetRun();

	tracker.startRun();
	tracker.startTurn();
	clock.advance(500);
	tracker.endTurn();
	clock.advance(100);

	expect(tracker.currentRun()).toEqual({ elapsedMs: 600, turns: 1 });
});

test("startRun during a run keeps the original start (steer/followUp)", () => {
	const clock = createClock();
	const tracker = createElapsedTracker(clock.now);
	tracker.startRun();
	clock.advance(5_000);
	tracker.startRun();
	tracker.startTurn();
	clock.advance(1_000);
	tracker.endTurn();
	tracker.startTurn();
	clock.advance(1_000);
	tracker.endTurn();

	expect(tracker.runElapsed()).toBe(7_000);
	expect(tracker.currentRun()).toEqual({ elapsedMs: 7_000, turns: 2 });
});

test("agent_end clears turn state: the cleared turn does not count", () => {
	const clock = createClock();
	const tracker = createElapsedTracker(clock.now);
	tracker.startRun();
	tracker.startTurn();
	tracker.clearTurn();
	clock.advance(1_000);
	tracker.endTurn();
	tracker.startTurn();
	clock.advance(1_000);
	tracker.endTurn();

	expect(tracker.currentRun()).toEqual({ elapsedMs: 2_000, turns: 1 });
});

test("without a running run, runElapsed is 0 and currentRun is undefined", () => {
	const clock = createClock();
	const tracker = createElapsedTracker(clock.now);
	expect(tracker.runElapsed()).toBe(0);
	expect(tracker.currentRun()).toBeUndefined();
	tracker.startTurn();
	clock.advance(2_000);
	tracker.endTurn();

	expect(tracker.currentRun()).toBeUndefined();
});

test("after reset a new run starts cleanly without old data", () => {
	const clock = createClock();
	const tracker = createElapsedTracker(clock.now);
	tracker.startRun();
	clock.advance(4_000);
	tracker.resetRun();
	tracker.startRun();
	clock.advance(300);

	expect(tracker.runElapsed()).toBe(300);
});
