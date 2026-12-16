/**
 * Run-clock + spinner module.
 *
 * - While working: updates the spinner text with the whole-run elapsed time (e.g. "⏱ 47s").
 *   The clock starts at the user's message and does NOT reset across turns — the user cares
 *   about the total wait, and steer/followUp messages must not restart it.
 * - When the agent fully stops (agent_settled): this module never reports a line. In the
 *   on-stop-only layout the tps module settles the same tracker so the summary line carries
 *   exactly the duration the spinner was showing.
 *
 * Design trade-offs:
 * - setWorkingMessage overwrites pi's default "Working... (Esc to interrupt)" — accepted, the
 *   elapsed time is the more valuable text.
 * - The run start uses the `input` event (the moment the user actually sent the message), not
 *   agent_start (slightly later). agent_start stays as a fallback for runs triggered by
 *   extension-injected messages that carry no user input event.
 * - Non-TUI modes (rpc / print) have hasUI === false: no timer, no spinner writes.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatTick } from "./format-utils.ts";

const TICK_MS = 1000;

/** Raw data settled at the end of one run. */
export interface RunSettlement {
	/** Whole-run elapsed time from user input to full stop (ms). */
	elapsedMs: number;
	/** Turns actually completed in this run. */
	turns: number;
}

/** Timing state, decoupled from Pi events so rules can be tested directly. */
export interface ElapsedTracker {
	/** Starts a run (or keeps the existing start when already running). */
	startRun(): void;
	/** Elapsed time of the running run (ms); 0 when nothing is running. */
	runElapsed(): number;
	/** Marks a turn as started (only the turn count uses it). */
	startTurn(): void;
	/** Ends a turn: bumps the count and clears turn state. */
	endTurn(): void;
	/** Read-only settlement view; undefined when nothing is running. */
	currentRun(): RunSettlement | undefined;
	/** Resets run state; called by whoever settles the run. */
	resetRun(): void;
	/** Clears turn state (agent_end). */
	clearTurn(): void;
}

/** Builds tracker state; `now` is injectable for deterministic tests. */
export function createElapsedTracker(now: () => number = () => Date.now()): ElapsedTracker {
	// Boolean flag instead of a timestamp sentinel so a clock starting at 0 works.
	let running = false;
	let runStartTime = 0;
	let inTurn = false;
	let turnCount = 0;
	return {
		startRun(): void {
			if (running) return;
			running = true;
			runStartTime = now();
			turnCount = 0;
		},
		runElapsed(): number {
			return running ? now() - runStartTime : 0;
		},
		startTurn(): void {
			inTurn = true;
		},
		endTurn(): void {
			if (inTurn) turnCount += 1;
			inTurn = false;
		},
		currentRun(): RunSettlement | undefined {
			if (!running) return undefined;
			return { elapsedMs: now() - runStartTime, turns: turnCount };
		},
		resetRun(): void {
			running = false;
			inTurn = false;
			runStartTime = 0;
			turnCount = 0;
		},
		clearTurn(): void {
			inTurn = false;
		},
	};
}

/** Injectable dependencies: the shared run clock (tps settles it) and shared stamp formatter. */
interface TurnElapsedOptions {
	tracker: ElapsedTracker;
}

/** Registers spinner events. */
export default function (pi: ExtensionAPI, options: TurnElapsedOptions): void {
	const tracker = options.tracker;
	let tickHandle: ReturnType<typeof setInterval> | null = null;

	const stopTick = () => {
		if (tickHandle !== null) {
			clearInterval(tickHandle);
			tickHandle = null;
		}
	};

	pi.on("input", async (event) => {
		// Only an idle user message starts a run; steer/followUp keep the original start.
		if (event.source === "interactive" || event.source === "rpc") tracker.startRun();
	});

	pi.on("agent_start", async () => {
		// Fallback: runs triggered by injected messages have no user input event.
		tracker.startRun();
	});

	pi.on("turn_start", async (_event, ctx) => {
		stopTick();
		tracker.startTurn();
		if (!ctx.hasUI) return;

		const tick = () => {
			// The spinner shows the whole-run time; it does not reset across turns.
			const elapsed = tracker.runElapsed();
			if (elapsed <= 0) return;
			ctx.ui.setWorkingMessage(`⏱ ${formatTick(elapsed)}`);
		};
		tick();
		tickHandle = setInterval(tick, TICK_MS);
	});

	pi.on("turn_end", async (_event, ctx) => {
		stopTick();
		tracker.endTurn();
		if (!ctx.hasUI) return;

		// Restore pi's default working text; per-turn numbers ride on the tps summary, not here.
		ctx.ui.setWorkingMessage(undefined);
	});

	pi.on("agent_end", async (_event, ctx) => {
		stopTick();
		tracker.clearTurn();
		if (!ctx.hasUI) return;
		ctx.ui.setWorkingMessage(undefined);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		stopTick();
		// Single settlement owner: the tps module settles the tracker and reports the summary.
		if (!ctx.hasUI) return;
		ctx.ui.setWorkingMessage(undefined);
	});
}
