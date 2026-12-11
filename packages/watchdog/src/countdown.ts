import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	continuationText,
	DECISION_MESSAGE,
	EMPTY_STREAK_WARN,
	MAX_HOLD_MS,
	POLL_MS,
	STATUS_KEY,
} from "./constants.ts";
import { MODE_POLICY } from "./mode.ts";
import { hasMessages } from "./run-scan.ts";
import {
	clearCountdown,
	createExchangeId,
	getActiveCtx,
	getLastMistake,
	getUnsubTerminalInput,
	isRunning,
	isSuspended,
	setActiveCtx,
	setDecisionWindow,
	setLastCheckContent,
	setLastMistake,
	setOnStopFired,
	setUnsubTerminalInput,
	state,
	stopWithoutCtx,
} from "./state.ts";
import { ctxAlive, editorHasText, publishState, publishStopped, renderStatus, userActive } from "./status.ts";

/** Countdown, pause/resume, teardown, and the in-boundary decision-check poll loop (v3.1). */

/**
 * A replaced session leaves us a dead ctx: pi exits on an uncaught timer throw, so hanging up beats painting.
 * Touches no UI and no event bus, because both die with the session that the ctx points at.
 */
function dropStaleCtx(ctx: ExtensionContext): boolean {
	if (ctxAlive(ctx)) return false;
	setActiveCtx(null);
	stopWithoutCtx();
	return true;
}

// Module-graph-proof reads: always fetch through the process-global carrier.
const activeCtx = () => getActiveCtx();
const unsubTerminalInput = () => getUnsubTerminalInput();
const lastMistake = () => getLastMistake();

/**
 * Stop or pause: clear countdown state and status; keep mode only pauses, and the tool stays registered
 * to keep the prompt cache stable. `force` means really stop, even in keep mode; `force = false` lets
 * keep mode just take a nap.
 */
export function teardown(ctx?: ExtensionContext, force = true, publish = true) {
	// Keep mode + soft stop = nap, not death; the next real user message wakes us up.
	const suspend = !force && isRunning() && MODE_POLICY[state.mode].sleepsOnAiStop;
	state.status = suspend ? "suspended" : "stopped";
	state.pausedByInput = false;
	state.pausedByActivity = false;
	state.interrupted = false;
	clearCountdown();
	if (!suspend) {
		// All the way off: wipe the status line and stop watching keys.
		try {
			(ctx ?? activeCtx())?.ui.setStatus(STATUS_KEY, undefined);
		} catch {
			// Stale ctx: its session took the status line away, so there is nothing left to wipe.
		}
		const unsub = unsubTerminalInput();
		if (unsub) {
			unsub();
			setUnsubTerminalInput(null);
		}
	} else {
		// Napping: keep the status line, so the user still sees ⏱⏸.
		const target = ctx ?? activeCtx();
		if (target) renderStatus(target);
	}
	if (publish) publishState();
}

/** Wake a paused keep-mode watchdog: keep the old settings, reset the nudge count. */
export function resumeWatchdog(ctx: ExtensionContext) {
	if (!isSuspended()) return;
	if (dropStaleCtx(ctx)) return;
	state.status = "running";
	state.nudgeCount = 0;
	state.interrupted = false;
	setOnStopFired(false); // A resumed run is a fresh run: its later stop may fire the hook once again.
	setActiveCtx(ctx);
	ensureTerminalInputListener(ctx);
	if (ctx.isIdle()) {
		if (!hasMessages(ctx)) {
			ctx.ui.notify(
				"watchdog: monitoring resumed, session has no messages yet; countdown starts after the AI's first run",
				"info",
			);
		}
	}
	renderStatus(ctx);
	ctx.ui.notify(
		`watchdog: keep-mode monitoring resumed (nudge after ${Math.round(state.timeoutMs / 1000)}s idle, up to ${state.maxNudges} times)`,
		"info",
	);
	publishState();
}

/** Watch raw keys: any key means the user is busy, so the in-boundary loop must hold (only interactive mode gives us onTerminalInput). */
export function ensureTerminalInputListener(ctx: ExtensionContext) {
	if (unsubTerminalInput()) return;
	const ui = ctx.ui as any;
	if (typeof ui.onTerminalInput !== "function") return;
	setUnsubTerminalInput(
		ui.onTerminalInput((data: string) => {
			state.lastInputAt = Date.now();
			// A raw ESC byte during the countdown is an instant cancel signal: the in-boundary loop polls
			// this flag every tick, and returning no entries means no stray nudge draft ever lands.
			if (data === "\x1b" || data === "\x1b]") state.escSeen = true;
		}),
	);
}

/**
 * The v3.1 in-boundary countdown: runs INSIDE `agent_before_settle`, which the host awaits — the settle
 * loop blocks for the whole wait. Polls every POLL_MS until the idle timeout elapses, then spends one
 * nudge. While the user types or presses keys the deadline holds in place (bounded by MAX_HOLD_MS, so an
 * editor left open cannot pin the session busy forever); Esc cancels instantly (returning before any
 * draft is composed, so no stray nudge entry can land — host abort-suppression is only the backstop).
 *
 * Returns the boundary result: undefined (let the session settle) or the nudge draft + continue:true.
 * Every path here either returns undefined or calls the nudger in countdown.ts, which owns budgets.
 */
export async function runCountdown(ctx: ExtensionContext): Promise<boolean> {
	// ESC stopped the last run: skip this idle spell entirely and wait for the user's next real message.
	if (state.interrupted) {
		renderStatus(ctx);
		return false;
	}
	// A restored session's first idle spell is old history, not real work; one skip is enough.
	if (state.restored) {
		state.restored = false;
		renderStatus(ctx);
		return false;
	}
	state.escSeen = false;
	let deadline = Date.now() + state.timeoutMs;
	const holdLimit = Date.now() + MAX_HOLD_MS;
	state.countdownDeadline = deadline;
	renderStatus(ctx);
	while (Date.now() < deadline) {
		await sleep(POLL_MS);
		if (!isRunning() || state.escSeen) {
			clearCountdown();
			return false;
		}
		if (dropStaleCtx(ctx)) return false;
		if (editorHasText(ctx) || userActive()) {
			// ⏱✍ hold: shift the deadline in place instead of arming a fresh full wait, but never past
			// the hold cap — an editor left open gives this spell up and lets the session settle.
			deadline += POLL_MS;
			state.pausedByInput = editorHasText(ctx);
			state.pausedByActivity = !state.pausedByInput;
			if (Date.now() > holdLimit) {
				clearCountdown();
				return false;
			}
			renderStatus(ctx);
			continue;
		}
		state.pausedByInput = false;
		state.pausedByActivity = false;
		state.countdownDeadline = deadline;
		renderStatus(ctx);
	}
	clearCountdown();
	// Budget: the cap auto-stops before spending a nudge over it.
	state.nudgeCount++;
	if (state.nudgeCount > state.maxNudges) {
		state.mode = "once"; // Hit the cap, so the run is stuck; stop even in keep mode.
		teardown(ctx);
		publishStopped("max-reached");
		ctx.ui.notify(`watchdog: nudged ${state.maxNudges} times with no progress, auto-stopped`, "warning");
		return false;
	}
	// Ask other extensions first: a listener (e.g. a driver loop with its own completion checks) answers
	// in the synchronous emit, and its answer replaces the model check entirely. One shot per check.
	const { askExternalCheck } = await import("./check.ts");
	const answer = askExternalCheck();
	if (answer) {
		if (answer.decision === "done") {
			// An external checker knows the work is over: no model check is needed to confirm what code
			// just verified. Stop hard, like the cap path, so keep mode cannot nap and re-arm later.
			state.mode = "once";
			teardown(ctx);
			publishStopped("ai-stop");
			return false;
		}
		// External continue: the boundary sends the checker's instruction as the work-turn ENTRY (v3.1,
		// no out-of-band send). No decision hint preceded it, so no window opens and folding keeps it.
		setLastCheckContent(answer.message?.trim() || continuationText(state.message || undefined));
		renderStatus(ctx);
		return true;
	}
	openDecisionWindow();
	renderStatus(ctx);
	return true;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Open a decision window and remember the check's prompt content. The nudge ENTRY itself is appended by
 * the boundary handler from this window — out-of-band sends are gone (v3.1); the entry draft is what
 * makes the check turn runnable.
 */
export function openDecisionWindow(): string {
	const exchangeId = createExchangeId();
	setDecisionWindow({ exchangeId });
	// The previous check's mistake rides along in the prompt: the model cannot learn from a failure it
	// never sees, and a fresh check with no mention of it is how the same mistake repeated twice.
	const prevMistake = lastMistake();
	const content =
		prevMistake === undefined
			? DECISION_MESSAGE
			: `${DECISION_MESSAGE}\n\nYour last check went unanswered because of your own mistake: ${prevMistake}. This is a new check — answer it now.`;
	setLastCheckContent(content);
	setLastMistake(undefined); // one mention per check; a new mistake replaces it
	// Broadcast the open decision window: consumers gating "done" must stand down while every other
	// tool is blocked here, or their refusal becomes an unsatisfiable demand (the done×verification
	// deadlock). The close side publishes from closeDecisionWindow.
	publishState();
	return content;
}

/** The empty-streak warn, fired from the boundary close path when silence hits the threshold. */
export function warnEmptyStreak(ctx: ExtensionContext, streak: number) {
	if (streak !== EMPTY_STREAK_WARN) return;
	ctx.ui.notify(
		"watchdog: the model replied empty 3 checks in a row — it looks broken; /watchdog stop if this is a loop",
		"warning",
	);
}
