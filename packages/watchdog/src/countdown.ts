import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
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

export function teardown(ctx?: ExtensionContext, force = true, publish = true) {
	const suspend = !force && isRunning() && MODE_POLICY[state.mode].sleepsOnAiStop;
	state.status = suspend ? "suspended" : "stopped";
	state.pausedByInput = false;
	state.pausedByActivity = false;
	state.interrupted = false;
	clearCountdown();
	if (!suspend) {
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
		const target = ctx ?? activeCtx();
		if (target) renderStatus(target);
	}
	if (publish) publishState();
}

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

export function ensureTerminalInputListener(ctx: ExtensionContext) {
	if (unsubTerminalInput()) return;
	const ui = ctx.ui as Partial<ExtensionUIContext>;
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

export async function runCountdown(ctx: ExtensionContext): Promise<boolean> {
	if (state.interrupted) {
		renderStatus(ctx);
		return false;
	}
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
	state.nudgeCount++;
	if (state.nudgeCount > state.maxNudges) {
		state.mode = "once"; // Hit the cap, so the run is stuck; stop even in keep mode.
		teardown(ctx);
		publishStopped("max-reached");
		ctx.ui.notify(`watchdog: nudged ${state.maxNudges} times with no progress, auto-stopped`, "warning");
		return false;
	}
	const { askExternalCheck } = await import("./check.ts");
	const answer = askExternalCheck();
	if (answer) {
		if (answer.decision === "done") {
			// Stop hard like the cap path, so keep mode cannot nap and re-arm later.
			state.mode = "once";
			teardown(ctx);
			publishStopped("ai-stop", false, "done");
			return false;
		}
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

function openDecisionWindow(): string {
	const exchangeId = createExchangeId();
	setDecisionWindow({ exchangeId });
	const prevMistake = lastMistake();
	const content =
		prevMistake === undefined
			? DECISION_MESSAGE
			: `${DECISION_MESSAGE}\n\nYour last check went unanswered because of your own mistake: ${prevMistake}. This is a new check — answer it now.`;
	setLastCheckContent(content);
	setLastMistake(undefined); // one mention per check; a new mistake replaces it
	// A decision window is open: consumers gating "done" must let the stop through — every tool except
	// watchdog_decide is blocked here, so their refusal would be an unsatisfiable demand.
	publishState();
	return content;
}

export function warnEmptyStreak(ctx: ExtensionContext, streak: number) {
	if (streak !== EMPTY_STREAK_WARN) return;
	ctx.ui.notify(
		"watchdog: the model replied empty 3 checks in a row — it looks broken; /watchdog stop if this is a loop",
		"warning",
	);
}
