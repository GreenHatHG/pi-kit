import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { ACTIVITY_GRACE_MS, STATUS_KEY, WATCHDOG_STOPPED_EVENT } from "./constants.ts";
import { getDecisionWindow, getPi, isRunning, isSuspended, state } from "./state.ts";

/** Emit on the pi bus; a stale handle after a reload throws, and a dead bus has no listeners to warn. */
function emitSafely(name: string, data: unknown) {
	try {
		getPi().events.emit(name, data);
	} catch {}
}

export function publishState() {
	emitSafely("watchdog:state", {
		running: isRunning(),
		// checkTurn=true means a decision window is open: every tool but watchdog_decide is blocked,
		// so a consumer's work-demanding refusal would be unsatisfiable — let the stop through.
		checkTurn: getDecisionWindow() !== null,
		suspended: isSuspended(),
		keepAlive: state.mode === "keep",
		countdownArmed: state.countdownDeadline != null,
		paused: state.pausedByInput || state.pausedByActivity,
		interrupted: state.interrupted,
		nudgeCount: state.nudgeCount,
		maxNudges: state.maxNudges,
		timeoutMs: state.timeoutMs,
	});
}

// `decision` marks a model-driven stop (done vs wait_user); manual and max-reached stops have none.
export function publishStopped(
	reason: "max-reached" | "manual" | "ai-stop",
	suspended = false,
	decision?: "done" | "wait_user",
) {
	emitSafely(WATCHDOG_STOPPED_EVENT, {
		reason,
		suspended,
		...(decision === undefined ? {} : { decision }),
		nudgeCount: state.nudgeCount,
		maxNudges: state.maxNudges,
	});
}

export function editorHasText(ctx: ExtensionContext): boolean {
	try {
		const text = (ctx.ui as Partial<ExtensionUIContext>).getEditorText?.();
		return typeof text === "string" && text.trim().length > 0;
	} catch {
		return false;
	}
}

export function userActive(): boolean {
	return Date.now() - state.lastInputAt < ACTIVITY_GRACE_MS;
}

/**
 * Is this ctx still usable? After a session replacement or reload pi makes every ctx call throw, and an
 * uncaught throw inside our timer kills the whole pi process, so timers must ask before they touch one.
 */
export function ctxAlive(ctx: ExtensionContext): boolean {
	try {
		void ctx.ui;
		return true;
	} catch {
		return false;
	}
}

function fg(ctx: ExtensionContext, color: "accent" | "dim" | "muted", text: string): string {
	const theme = (ctx.ui as Partial<ExtensionUIContext>).theme;
	return theme?.fg ? theme.fg(color, text) : text;
}

/** What the watchdog is doing right now; one value for both the status bar and /watchdog status. */
type WatchdogPhase =
	| { kind: "suspended" }
	| { kind: "interrupted" }
	| { kind: "counting"; remainingSeconds: number }
	| { kind: "paused-input" }
	| { kind: "paused-activity" }
	| { kind: "idle" };

/**
 * Current phase. Status bar and /watchdog status both render from this, so the branch order lives
 * here only; two copies in two different orders is how they drifted apart before.
 */
export function currentPhase(): WatchdogPhase {
	if (isSuspended()) return { kind: "suspended" };
	if (state.interrupted) return { kind: "interrupted" };
	if (state.pausedByInput) return { kind: "paused-input" };
	if (state.pausedByActivity) return { kind: "paused-activity" };
	if (state.countdownDeadline != null) {
		const remainingSeconds = Math.max(0, Math.ceil((state.countdownDeadline - Date.now()) / 1000));
		return { kind: "counting", remainingSeconds };
	}
	return { kind: "idle" };
}

/** /watchdog status wording per phase; tests match these strings, so keep them stable. */
export function phaseText(phase: WatchdogPhase): string {
	switch (phase.kind) {
		case "counting":
			return `nudge in ${phase.remainingSeconds}s`;
		case "paused-input":
			return "paused: you're typing (resumes when the box is empty)";
		case "paused-activity":
			return "paused: you're pressing keys (resumes when you stop)";
		case "interrupted":
			return "ESC-interrupted (no nudge this idle spell, resumes after your next message)";
		case "suspended":
			// /watchdog status reports a nap with its own wording before reaching here.
			return "keep-mode monitoring paused (next message resumes it)";
		case "idle":
			return "waiting for the AI to go idle";
	}
}

export function renderStatus(ctx: ExtensionContext) {
	// A nap has running=false but still owns the status line, so don't bail out on it.
	if (!isRunning() && !isSuspended()) return;
	// Never let a paint throw: this runs from a timer, and pi exits on an uncaught timer error.
	try {
		const count = fg(ctx, "dim", ` ${state.nudgeCount}/${state.maxNudges}`);
		const phase = currentPhase();
		let glyph: string;
		switch (phase.kind) {
			case "suspended":
				glyph = fg(ctx, "muted", "⏱⏸");
				break;
			case "interrupted":
				// ESC stopped the last run: no nudge this idle spell, so show that.
				glyph = fg(ctx, "muted", "⏱⏹");
				break;
			case "counting":
				glyph = fg(ctx, "accent", `⏱${phase.remainingSeconds}s`);
				break;
			case "paused-input":
			case "paused-activity":
				glyph = fg(ctx, "muted", "⏱✍");
				break;
			case "idle":
				glyph = fg(ctx, "muted", "⏱▶");
				break;
		}
		ctx.ui.setStatus(STATUS_KEY, glyph + count);
	} catch {
		// Stale ctx: that status line went away with its session, so there is nothing to paint.
	}
}
