import type {
	AgentEndEvent,
	AgentSettledEvent,
	AgentStartEvent,
	ExtensionAPI,
	ExtensionContext,
	InputEvent,
	MessageEndEvent,
	SessionShutdownEvent,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { registerWatchdogCommand } from "./command.ts";
import { parseConfig, parseEnvConfig } from "./config.ts";
import { continuationText } from "./constants.ts";
import { armCountdown, resumeWatchdog, teardown } from "./countdown.ts";
import { markProactiveStop, recordProactiveStop } from "./decide-tool.ts";
import { type DecisionCardData, registerDecisionCardRenderers } from "./decision-card.ts";
import { getExpandedCardIds, getExpandedHintIds } from "./expanded.ts";
import { registerWatchdogContextFolding } from "./fold.ts";
import { MODE_POLICY } from "./mode.ts";
import { onAgentSettled, onToolCall } from "./policy.ts";
import { decisionOutcome, lastAssistantText, runError, runWasAborted, settledMessages } from "./run-scan.ts";
import { startWatchdog } from "./start.ts";
import {
	clearCountdown,
	getDecisionWindow,
	getEmptyStreak,
	getPendingProactiveStop,
	getPi,
	isRunning,
	isSuspended,
	resetGlobalsForNewSession,
	setActiveCtx,
	setDecisionWindow,
	setEmptyStreak,
	setLastMistake,
	setPendingProactiveStop,
	setPi,
	setSilentStopWarned,
	setToolRegistered,
	state,
} from "./state.ts";
import { publishState, renderStatus } from "./status.ts";
import { isRestoredReason } from "./utils.ts";

/** After this many silent checks in a row, tell the user the model looks broken. */
const EMPTY_STREAK_WARN = 3;

export default function (extensionApi: ExtensionAPI) {
	// The state carrier is process-global (see state.ts), so a factory run — a new session in pi, or a
	// fresh module graph in tests — must reset it to what a brand-new module graph used to hold.
	resetGlobalsForNewSession();
	setPi(extensionApi);
	// pi re-runs this factory for every new session but keeps the module cached, so clear the flag here.
	// Left alone it would carry the previous session's registration into this one, whose tool table is empty,
	// and startWatchdog would skip registerDecideTool, leaving the AI without watchdog_decide.
	setToolRegistered(false);
	setEmptyStreak(0);
	setSilentStopWarned(false);
	// Same reason: a stop whose run never settled must not follow us into the new session.
	setPendingProactiveStop(null);

	// Must run now, not at start: resuming a session replays saved nudge messages, and a missing renderer would show their raw text.
	registerDecisionCardRenderers(getPi());
	// Both types of a check keep one open state per exchange by entry id, so they reset on a new run.
	getExpandedHintIds().clear();
	getExpandedCardIds().clear();

	// ---- Every hook we listen to, in lifecycle order. ----

	// Before each model call: fold old decision exchanges out of the request view only.
	registerWatchdogContextFolding(getPi());
	// Session opens: start from PI_WATCHDOG when it is set.
	getPi().on("session_start", onSessionStart);

	// User sends a real message: wake a paused run and clear the ESC stop.
	getPi().on("input", onInput);
	getPi().on("agent_start", onAgentStart);
	// During a decision turn: block every tool except watchdog_decide.
	getPi().on("tool_call", onToolCall);
	// A user message saved mid-check: the check is void, the user is in charge now.
	getPi().on("message_end", onMessageEnd);
	// A run ends: remember if the user pressed ESC.
	getPi().on("agent_end", onAgentEnd);
	// Run fully settled: write a proactive stop's card and fold marker, close the decision turn, re-arm.
	getPi().on("agent_settled", onAgentSettled);
	getPi().on("agent_settled", onProactiveStopSettled);
	getPi().on("session_shutdown", onSessionShutdown);
	getPi().events.on("watchdog:state:query", publishState);

	registerWatchdogCommand();
}

// ---------- what each hook does ----------

/** Session opened: auto-start when the env var asks for it. */
function onSessionStart(event: SessionStartEvent, ctx: ExtensionContext) {
	// Reload means a manual hot-reload mid-session: the watchdog was already shut down for it, and
	// auto-restarting here would count down on a session that did no work yet. /watchdog starts it again.
	if (event.reason === "reload") {
		if (parseEnvConfig()?.ok) {
			ctx.ui.notify("watchdog: not auto-started after reload; /watchdog to restart", "info");
		}
		return;
	}
	const envConfig = parseEnvConfig();
	if (envConfig?.ok && !isRunning()) {
		// Env start and the manual command share startWatchdog; folding is handled by the context hook either way.
		startWatchdog(
			ctx,
			envConfig.timeoutSeconds,
			envConfig.message ?? "", // Extra instruction only; the trigger line never changes.
			envConfig.maxNudges,
			envConfig.keepAlive,
			isRestoredReason(event.reason), // Resumed sessions wait for the first agent_settled.
		);
	} else {
		// Env var set but bad: say why, don't skip silently.
		const raw = process.env.PI_WATCHDOG?.trim();
		if (raw && raw !== "0" && raw !== "false" && raw !== "1" && raw !== "true") {
			const r = parseConfig(raw);
			if (!r.ok) {
				ctx.ui.notify(
					`watchdog: bad PI_WATCHDOG (${r.error}), not started. Usage: PI_WATCHDOG="timeout=30 max=100 message=continue mode=keep"`,
					"warning",
				);
			}
		}
	}
}

/** A run started: stop counting and forget any pause. */
function onAgentStart(_event: AgentStartEvent, ctx: ExtensionContext) {
	if (!isRunning()) return;
	setActiveCtx(ctx);
	state.pausedByInput = false;
	state.pausedByActivity = false;
	setSilentStopWarned(false); // A new run gets its own one warn.
	// Don't clear `interrupted` here: a run can be started by another extension, so only a real user message clears it.
	clearCountdown();
	renderStatus(ctx);
}

/**
 * A run ended: flag a user stop from the "aborted" stopReason (ESC, or another extension's abort).
 *
 * Our own paths never land here as a stop any more: the tool ends its turn with `terminate: true`, so no
 * abort is fired and no synthesized "request ended" row is written. A stop answer also clears `running`
 * before the run ends, which the guard below reads.
 */
function onAgentEnd(event: AgentEndEvent, ctx: ExtensionContext) {
	const decisionWindow = getDecisionWindow();
	if (isRunning() && decisionWindow !== null) {
		// Pi may retry a run internally, so read the newest decision from every agent_end; the
		// final one before agent_settled decides whether the check really failed.
		const error = runError(event.messages);
		decisionWindow.failed = error !== undefined;
		decisionWindow.failureMessage = error;
	}
	if (!isRunning() || !runWasAborted(event.messages)) return;
	state.interrupted = true;
	if (decisionWindow !== null) {
		// ESC during a decision turn means the user took over: mark it superseded so agent_settled won't continue.
		decisionWindow.aborted = true;
		// If the user had already sent a real message, the model may have been cut off before answering it.
		if (
			Array.isArray(event.messages) &&
			event.messages.some((m) => (m as { role?: unknown } | undefined)?.role === "user")
		) {
			ctx.ui.notify(
				"watchdog: the decision turn was interrupted; if the message you sent got no answer, please resend",
				"warning",
			);
		}
	}
	renderStatus(ctx); // Show ⏱⏹ now, not after agent_settled.
	publishState();
}

/**
 * Write down a real user message that landed inside a check turn.
 *
 * pi hands us the message, not the app message, so this is where we can see it: no customType, no
 * watchdog marker, just a plain user row. Two things follow from it. The run really is still ours —
 * a nudge is queued as `steer`, which pi delivers without ending the run — so `hasPendingMessages`
 * reads false by the time the turn settles and cannot be asked. And the user is now ahead of us: the
 * answer being computed is about a request they have already moved past, so the check must fold as
 * `superseded` instead of sending a continuation on top of their message.
 */
function onMessageEnd(event: MessageEndEvent) {
	const decisionWindow = getDecisionWindow();
	if (decisionWindow === null) return;
	if ((event.message as { role?: unknown }).role !== "user") return;
	decisionWindow.userInterjected = true;
}

/**
 * Record an AI stop taken outside a check turn. Held until the run settles because both halves of the
 * record belong after the wrap-up: the history card describes a finished stop, and the fold marker has
 * to be the last row of the turn it closes. Writing them here, not inside the tool, is what keeps the
 * AI's closing text inside the folded range instead of leaving it in every later request.
 */
function onProactiveStopSettled(_event: AgentSettledEvent) {
	const stop = getPendingProactiveStop();
	setPendingProactiveStop(null);
	if (stop === null) return;
	recordProactiveStop(stop);
	markProactiveStop(stop);
}

/** A real user message wakes a paused keep-mode run and clears the ESC stop; extension messages are our own nudges, so skip them. */
function onInput(event: InputEvent, ctx: ExtensionContext) {
	if (event.source === "extension") return;
	if (isRunning() && state.interrupted) {
		state.interrupted = false; // User is back, so nudging can resume.
		publishState();
	}
	if (isSuspended() && !isRunning() && MODE_POLICY[state.mode].resumesOnUserMessage) {
		resumeWatchdog(ctx);
	}
}

/** Session closing: clean up. A reload just rebinds extensions, so don't broadcast a fake stop. */
function onSessionShutdown(event: SessionShutdownEvent, ctx: ExtensionContext) {
	setDecisionWindow(null);
	setPendingProactiveStop(null);
	// Session is going away, so stop hard; on reload keep quiet, others just get rebound.
	teardown(ctx, true, event.reason !== "reload");
	// Session replacement (/clear, /resume, /fork) makes this ctx stale before the next session_start.
	// Drop it so no later fallback (e.g. teardown without a ctx) can touch the dead context.
	setActiveCtx(null);
}
