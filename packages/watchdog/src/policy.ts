import type {
	AgentSettledEvent,
	ExtensionContext,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import {
	type ExternalCheckAnswer,
	type ExternalCheckEvent,
	WATCHDOG_CHECK_EVENT,
	CONTINUATION_MESSAGE_TYPE,
	continuationText,
	DECISION_CONTINUE,
	DECISION_DONE,
	DECISION_ENTRY_TYPE,
	DECISION_WAIT_USER,
	EMPTY_REPLY_NOTE,
	FOLD_MESSAGE_TYPE,
	TOOL_NAME,
} from "./constants.ts";
import { armCountdown } from "./countdown.ts";
import { type DecisionCardData } from "./decision-card.ts";
import { MODE_POLICY } from "./mode.ts";
import { decisionOutcome, lastAssistantText, settledMessages } from "./run-scan.ts";
import {
	clearCountdown,
	getDecisionWindow,
	getEmptyStreak,
	getPendingProactiveStop,
	getPi,
	isRunning,
	isSuspended,
	setDecisionWindow,
	setEmptyStreak,
	setLastMistake,
	setPendingProactiveStop,
	stopWithoutCtx,
	setActiveCtx,
	setSilentStopWarned,
	state,
} from "./state.ts";
import { publishState, renderStatus } from "./status.ts";
import { isRecord } from "./utils.ts";

/** After this many silent checks in a row, tell the user the model looks broken. */
const EMPTY_STREAK_WARN = 3;

/**
 * Block all tools except watchdog_decide during a decision turn, so the exchange stays one clean foldable block.
 *
 * The block also carries `terminate: true`, which is what lets the answer end the turn without an abort:
 * pi only stops after a tool batch when EVERY finalized result in it is terminating. On its own the block
 * means "the model reached for a tool and got nothing" — that is not an answer, so the check ends as
 * `empty` and the next countdown retries it, exactly like a check that came back silent. In a mixed batch
 * (a blocked tool next to watchdog_decide) it makes the whole batch terminating, so the answer still ends
 * the turn instead of costing one more model call.
 */
export function onToolCall(event: ToolCallEvent): ToolCallEventResult | undefined {
	const decisionWindow = getDecisionWindow();
	if (decisionWindow === null) return;
	if (event.toolName === TOOL_NAME) return;
	// The model reached for a wrong tool in a check turn: record it, so the card and the next check can say
	// what went wrong instead of a blanket "no answer".
	decisionWindow.mistake = `tried to call "${event.toolName}" in the check turn — every tool except ${TOOL_NAME} is blocked there`;
	return {
		block: true,
		terminate: true,
		reason:
			`This is a watchdog check turn: every tool except ${TOOL_NAME} is blocked, and nothing you do here reaches the user. ` +
			`Call ${TOOL_NAME} to answer — "${DECISION_CONTINUE}" if work remains, "${DECISION_DONE}" if the task is finished, ` +
			`"${DECISION_WAIT_USER}" if you are waiting on the user. Your text is kept as a message, but it is not an answer.`,
	};
}

/**
 * Close the decision turn, then re-arm. A stop answer already set running=false; a continue answer only
 * ended its turn, so the continuation below is what starts the real work.
 *
 * The turn was cut short by pi, not by us: the tool result carries `terminate: true`, so pi skips the
 * follow-up model call and no abort is fired. Nothing here has to clean up after a phantom row.
 */
export async function onAgentSettled(_event: AgentSettledEvent, ctx: ExtensionContext) {
	const window = getDecisionWindow();
	setDecisionWindow(null);
	// The window is gone either way: publish before any return, so consumers gating tools off the
	// state broadcast (verification gate × "done") see the check turn close.
	publishState();
	if (window !== null) {
		// A decision turn is void (superseded) when the user jumped in, the turn isn't idle, or ESC hit.
		// We must still drop a terminal marker, or the "keep until a marker" rule makes the decision prompt stick forever.
		const superseded =
			!ctx.isIdle() || ctx.hasPendingMessages() || window.userInterjected === true || window.aborted === true;
		const outcome = decisionOutcome(window, superseded);
		// A check answered with text but no tool call is a mistake too: the model wrote its delivery into a
		// channel the watchdog ignores, so the answer never counted. Recorded here from the run's last
		// assistant message (the same scan runError uses), because no tool_call hook fires for prose.
		if (
			outcome === "empty" &&
			window.mistake === undefined &&
			lastAssistantText(settledMessages(_event)) !== undefined
		) {
			window.mistake = `answered with text instead of calling ${TOOL_NAME} — text is not an answer`;
		}
		// A mistake (wrong tool, text-only answer) rides into the next check's prompt, so the model sees what
		// it did wrong; kept only for an empty check, or the note would outlive the exchange it explains —
		// an answered check folds whole, so its evidence is gone and the note would dangle without a referent.
		if (outcome === "empty" && window.mistake !== undefined) setLastMistake(window.mistake);
		// A check that never answered (provider error, or an empty reply) is retried by the next
		// countdown, not on the spot: the timer re-arms and that check spends the next nudge from the
		// same max= budget (sendDecision caps and auto-stops).
		const rearm = isRunning() && (outcome === "failed" || outcome === "empty");
		if (outcome === "stop" || outcome === "superseded" || rearm) {
			getPi().sendMessage(
				{
					customType: FOLD_MESSAGE_TYPE,
					content: "",
					display: false,
					details: {
						exchangeId: window.exchangeId,
						outcome,
						// The mistake rides on the fold marker: folding reads it to keep the assistant row that
						// carries the evidence, so the next check's mistake note has its proof in view.
						...(outcome === "empty" && window.mistake !== undefined ? { mistake: window.mistake } : {}),
					},
				},
				{ triggerTurn: false },
			);
		} else {
			// "continue" means work remains: send the continue message to start the real work turn.
			// It is both the fold's end marker and the only kept message from the whole exchange.
			getPi().sendMessage(
				{
					customType: CONTINUATION_MESSAGE_TYPE,
					content: continuationText(state.message || undefined),
					display: true,
					details: { exchangeId: window.exchangeId },
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		}
		// History record only: it gets a TUI renderer and stays for reading back, but never enters the model context.
		// One entry per exchange. The reply is the note the AI passed to watchdog_decide; a failed check keeps the
		// provider error, and a check where the model made a mistake says what it did instead of a blanket "no answer".
		const reply =
			window.note ?? window.mistake ?? (outcome === "empty" ? EMPTY_REPLY_NOTE : window.failureMessage || undefined);
		// Only true silence counts toward the streak: a mistake means the check's prompt changes next time
		// (the model sees its mistake), and failed means the provider died — neither is "the model went quiet".
		let streak: number | undefined;
		if (outcome === "empty" && window.mistake === undefined) {
			setEmptyStreak(getEmptyStreak() + 1);
			streak = getEmptyStreak();
			if (getEmptyStreak() === EMPTY_STREAK_WARN) {
				ctx.ui.notify(
					`watchdog: the model replied empty ${EMPTY_STREAK_WARN} checks in a row — it looks broken; /watchdog stop if this is a loop`,
					"warning",
				);
			}
		} else if (outcome !== "failed") {
			setEmptyStreak(0);
		}
		getPi().appendEntry<DecisionCardData>(DECISION_ENTRY_TYPE, {
			exchangeId: window.exchangeId,
			outcome,
			reply,
			decision:
				window.decision === DECISION_CONTINUE ? undefined : (window.decision as "done" | "wait_user" | undefined),
			suspended: outcome === "stop" && (window.suspended ?? isSuspended()),
			...(streak !== undefined ? { emptyStreak: streak } : {}),
			nudgeCount: state.nudgeCount,
			maxNudges: state.maxNudges,
			ts: Date.now(),
		});
	}
	if (!isRunning()) return;
	setActiveCtx(ctx);
	armCountdown(ctx); // Queued turns and failed/empty checks are done, so count down again.
}

// ---------- external-check contract (moved from check.ts) ----------

/**
 * Fire the external-check event and take the first valid answer. Handlers run synchronously inside the
 * emit, so by the time this returns every listener has had its say. A handler without a valid answer
 * just returns undefined and the built-in model check stays in charge.
 */
export function askExternalCheck(): ExternalCheckAnswer | undefined {
	// The answer travels in the payload: EventEmitter drops handler return values, so a writable
	// `answer` slot on the event is the only channel a synchronous listener can reply through.
	const event: ExternalCheckEvent = { nudgeCount: state.nudgeCount, maxNudges: state.maxNudges };
	getPi().events.emit(WATCHDOG_CHECK_EVENT, event);
	const answer = event.answer;
	if (!isRecord(answer)) return undefined;
	const decision = (answer as { decision?: unknown }).decision;
	if (decision !== "continue" && decision !== "done") return undefined;
	const message = (answer as { message?: unknown }).message;
	return { decision, message: typeof message === "string" && message.trim() ? message : undefined };
}

/**
 * Send an external checker's continue instruction as the real work-turn message. Reuses the plain
 * continuation type — no decision hint preceded it, so folding finds no range and keeps it whole,
 * which is exactly right: it is a real instruction the model must see in later requests too.
 */
export function sendExternalContinuation(ctx: ExtensionContext, message: string | undefined) {
	try {
		const content = message?.trim() || continuationText(state.message || undefined);
		getPi().sendMessage(
			{
				customType: CONTINUATION_MESSAGE_TYPE,
				content,
				display: true,
				details: {},
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	} catch {
		// Same stale-ctx story as the normal check path: the send failed, so stop for real instead of
		// leaving a watchdog that fires on a dead session.
		stopWithoutCtx();
		return;
	}
	renderStatus(ctx);
}
