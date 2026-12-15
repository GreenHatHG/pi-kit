import type {
	AgentEndEvent,
	AgentSettledEvent,
	AgentStartEvent,
	ExtensionAPI,
	ExtensionContext,
	InputEvent,
	MessageEndEvent,
	SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import { registerWatchdogCommand } from "./command.ts";
import { resumeWatchdog, teardown } from "./countdown.ts";
import { markProactiveStop, recordProactiveStop } from "./decide-tool.ts";
import { registerDecisionCardRenderers } from "./decision-card.ts";
import { onSessionStart } from "./enabler.ts";
import { getExpandedCardIds, getExpandedHintIds } from "./expanded.ts";
import { registerWatchdogContextFolding } from "./fold.ts";
import { MODE_POLICY } from "./mode.ts";
import { registerPaneFlags } from "./pane.ts";
import { onAgentSettled, onBeforeSettle, onToolCall } from "./policy.ts";
import { runError, runWasAborted } from "./run-scan.ts";
import {
	clearCountdown,
	getDecisionWindow,
	getPendingProactiveStop,
	getPi,
	isRunning,
	isSuspended,
	resetGlobalsForNewSession,
	setActiveCtx,
	setDecisionWindow,
	setEmptyStreak,
	setPendingProactiveStop,
	setPi,
	setSilentStopWarned,
	setToolRegistered,
	state,
} from "./state.ts";
import { publishState, renderStatus } from "./status.ts";

export default function (extensionApi: ExtensionAPI) {
	resetGlobalsForNewSession();
	setPi(extensionApi);
	// A launcher may hand the pane contract as flags; pi refuses a flag nobody registered.
	registerPaneFlags(extensionApi);
	// The factory re-runs per session but jiti keeps the module cached; a stale flag would skip
	// registerDecideTool in a session whose tool table is empty.
	setToolRegistered(false);
	setEmptyStreak(0);
	setSilentStopWarned(false);
	setPendingProactiveStop(null);

	// Register at factory time: a resumed session replays saved nudge messages, and a missing
	// renderer would show their raw text.
	registerDecisionCardRenderers(getPi());
	getExpandedHintIds().clear();
	getExpandedCardIds().clear();

	registerWatchdogContextFolding(getPi());
	getPi().on("session_start", onSessionStart);

	getPi().on("input", onInput);
	getPi().on("agent_start", onAgentStart);
	getPi().on("tool_call", onToolCall);
	getPi().on("message_end", onMessageEnd);
	getPi().on("agent_end", onAgentEnd);
	getPi().on("agent_before_settle", onBeforeSettle);
	getPi().on("agent_settled", onAgentSettled);
	getPi().on("agent_settled", onProactiveStopSettled);
	getPi().on("session_shutdown", onSessionShutdown);
	getPi().events.on("watchdog:state:query", publishState);

	registerWatchdogCommand();
}

function onAgentStart(_event: AgentStartEvent, ctx: ExtensionContext) {
	if (!isRunning()) return;
	setActiveCtx(ctx);
	state.pausedByInput = false;
	state.pausedByActivity = false;
	setSilentStopWarned(false);
	// Only a real user message clears it: another extension can start a run.
	clearCountdown();
	renderStatus(ctx);
}

function onAgentEnd(event: AgentEndEvent, ctx: ExtensionContext) {
	const decisionWindow = getDecisionWindow();
	if (isRunning() && decisionWindow !== null) {
		// Pi may retry a run internally: the final agent_end before agent_settled decides.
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
	renderStatus(ctx);
	publishState();
}

// A nudge is queued as `steer`, which pi delivers without ending the run, so hasPendingMessages
// reads false by settle time — this user-row scan is the only interjection signal.
function onMessageEnd(event: MessageEndEvent) {
	const decisionWindow = getDecisionWindow();
	if (decisionWindow === null) return;
	if ((event.message as { role?: unknown }).role !== "user") return;
	decisionWindow.userInterjected = true;
}

function onProactiveStopSettled(_event: AgentSettledEvent) {
	const stop = getPendingProactiveStop();
	setPendingProactiveStop(null);
	if (stop === null) return;
	recordProactiveStop(stop);
	markProactiveStop(stop);
}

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

function onSessionShutdown(event: SessionShutdownEvent, ctx: ExtensionContext) {
	setDecisionWindow(null);
	setPendingProactiveStop(null);
	// Session is going away, so stop hard; on reload keep quiet, others just get rebound.
	teardown(ctx, true, event.reason !== "reload");
	// Session replacement makes this ctx stale before the next session_start.
	setActiveCtx(null);
}
