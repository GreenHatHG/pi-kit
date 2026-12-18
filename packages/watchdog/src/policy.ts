import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import type {
	AgentBeforeSettleEvent,
	AgentBeforeSettleEventResult,
	AgentSettledEvent,
	AgentToolResult,
	CustomEntryDraft,
	CustomMessageEntryDraft,
	ExtensionContext,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import {
	CONTINUATION_MESSAGE_TYPE,
	continuationText,
	DECISION_CONTINUE,
	DECISION_DONE,
	DECISION_ENTRY_TYPE,
	DECISION_MESSAGE_TYPE,
	DECISION_WAIT_USER,
	EMPTY_REPLY_NOTE,
	type ExternalCheckAnswer,
	type ExternalCheckEvent,
	FOLD_MESSAGE_TYPE,
	STOP_MESSAGE_TYPE,
	type StopDecision,
	TOOL_NAME,
	WATCHDOG_CHECK_EVENT,
} from "./constants.ts";
import { runCountdown, teardown, warnEmptyStreak } from "./countdown.ts";
import type { DecisionCardData } from "./decision-card.ts";
import { paneOnStop, panePidfile } from "./pane.ts";
import { branchEndsWithAssistantError, decisionOutcome, lastAssistantTextFromBranch } from "./run-scan.ts";
import {
	createExchangeId,
	getDecisionWindow,
	getEmptyStreak,
	getLastCheckContent,
	getPi,
	hasOnStopFired,
	isRunning,
	isSuspended,
	type PendingProactiveStop,
	setActiveCtx,
	setDecisionWindow,
	setEmptyStreak,
	setLastMistake,
	setOnStopFired,
	setPendingProactiveStop,
	state,
} from "./state.ts";
import { publishState, publishStopped } from "./status.ts";
import { isRecord } from "./utils.ts";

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
 * Close the decision turn at the settle boundary (v3.1): an answered "continue" becomes the in-band
 * continuation (entry draft + `continue: true`); every other outcome closes with its fold marker and
 * history card as entry drafts. onAgentSettled stays only as the fallback closer for runs that never
 * reach the boundary (real pi skips it when a run was aborted).
 */
export async function onAgentSettled(_event: AgentSettledEvent, ctx: ExtensionContext) {
	const window = getDecisionWindow();
	if (window !== null) {
		// Fallback close for runs that never reached the boundary (real pi skips it when a run was
		// aborted): here the session IS idle, so the idle check applies again.
		closeDecisionWindow(
			window,
			resolvedOutcome(
				window,
				_event.aborted === true,
				() => ctx.isIdle(),
				() => ctx.hasPendingMessages(),
			),
			false,
			ctx,
		);
	}
	setActiveCtx(ctx);
	// No re-arm here (v3.1): the countdown lives in the boundary handler; after an aborted run the
	// interrupted flag suppresses the next countdown on its own.
}

/**
 * What ended the decision turn, computed ONCE from every signal. Both the close-out drafts and the
 * continuation decision must read the same value — computing superseded after the close-out let an
 * aborted boundary record a "continue" card with no fold marker and a wrongly reset streak.
 *
 * `checkIdle` is passed in because the two paths disagree on it: at the boundary the run is still
 * active (idle is false for the WHOLE dispatch), while the settled fallback runs after the session
 * went idle, where it is meaningful.
 */
function resolvedOutcome(
	window: NonNullable<ReturnType<typeof getDecisionWindow>>,
	runAborted: boolean,
	checkIdle: (() => boolean) | undefined,
	hasPending: (() => boolean) | undefined,
): DecisionCardData["outcome"] {
	const superseded =
		runAborted ||
		checkIdle?.() === false ||
		hasPending?.() === true ||
		window.userInterjected === true ||
		window.aborted === true;
	return decisionOutcome(window, superseded);
}

/**
 * Close an open decision window and return what the boundary should commit. Shared by the boundary
 * handler (primary) and onAgentSettled (fallback), so cards, fold markers and streak accounting cannot
 * drift between the two paths. `outcome` is computed by the caller via resolvedOutcome() BEFORE this
 * runs. `asDrafts` selects the channel: true → entry drafts returned from `agent_before_settle`; false →
 * direct sendMessage/appendEntry from `agent_settled`, where the boundary never fired.
 */
function closeDecisionWindow(
	window: NonNullable<ReturnType<typeof getDecisionWindow>>,
	outcome: DecisionCardData["outcome"],
	asDrafts: boolean,
	ctx: ExtensionContext,
): (CustomEntryDraft | CustomMessageEntryDraft)[] {
	setDecisionWindow(null);
	// The window is gone either way: publish before any return, so consumers gating tools off the
	// state broadcast (verification gate × "done") see the check turn close.
	publishState();
	const drafts: (CustomEntryDraft | CustomMessageEntryDraft)[] = [];
	if (outcome === "continue") {
		setEmptyStreak(0); // an answered check is the opposite of a silent one
	} else {
		// No tool_call hook fires for prose, so scan the branch: the run that just ended is the tip, its
		// newest assistant row IS this turn's.
		if (outcome === "empty" && window.mistake === undefined && lastAssistantTextFromBranch(ctx) !== undefined) {
			window.mistake = `answered with text instead of calling ${TOOL_NAME} — text is not an answer`;
		}
		// The mistake is kept only for an empty check: an answered check folds whole, so the note would
		// outlive the exchange it explains.
		if (outcome === "empty" && window.mistake !== undefined) setLastMistake(window.mistake);
		const marker: CustomMessageEntryDraft = {
			type: "custom_message",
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
		};
		if (asDrafts) drafts.push(marker);
		else getPi().sendMessage(marker, { triggerTurn: false });
	}
	// The reply picks the most specific row: note, mistake, empty-note backstop, or provider error.
	const reply =
		window.note ?? window.mistake ?? (outcome === "empty" ? EMPTY_REPLY_NOTE : window.failureMessage || undefined);
	// Only true silence counts toward the streak: a mistake changes the next prompt, and a failure is
	// the provider dying — neither is "the model went quiet".
	let streak: number | undefined;
	if (outcome === "empty" && window.mistake === undefined) {
		setEmptyStreak(getEmptyStreak() + 1);
		streak = getEmptyStreak();
		warnEmptyStreak(ctx, streak);
	} else if (outcome !== "failed") {
		setEmptyStreak(0);
	}
	const cardData: DecisionCardData = {
		exchangeId: window.exchangeId,
		outcome,
		reply,
		decision: window.decision === DECISION_CONTINUE ? undefined : (window.decision as "done" | "wait_user" | undefined),
		suspended: outcome === "stop" && (window.suspended ?? isSuspended()),
		...(streak !== undefined ? { emptyStreak: streak } : {}),
		nudgeCount: state.nudgeCount,
		maxNudges: state.maxNudges,
		ts: Date.now(),
	};
	const card: CustomEntryDraft = {
		type: "custom",
		customType: DECISION_ENTRY_TYPE,
		data: cardData,
	};
	if (asDrafts) drafts.push(card);
	else getPi().appendEntry<DecisionCardData>(DECISION_ENTRY_TYPE, cardData);
	return drafts;
}

/**
 * The v3.1 boundary handler — the watchdog's whole idle engine, in-band. Two roles in one dispatch:
 * close an open decision window (an answered "continue" becomes the continuation entry draft +
 * `continue: true`; every other outcome becomes fold-marker + card drafts and the session settles),
 * or run the countdown (block in-band until the idle timeout elapses, then append the nudge entry and
 * return `continue: true` — the check turn STARTS from the boundary).
 *
 * A stop answer reaches the close path with the watchdog already torn down, so the open window gates
 * the close, not liveness — but the COUNTDOWN only runs when the watchdog is actually running.
 *
 * The superseded test cannot read ctx.isIdle() here (the run is still active for the whole boundary
 * dispatch); the countdown loop likewise never consults isIdle() — it owns the wait by construction.
 */
export async function onBeforeSettle(
	event: AgentBeforeSettleEvent,
	ctx: ExtensionContext,
): Promise<AgentBeforeSettleEventResult | undefined> {
	const window = getDecisionWindow();
	if (window !== null) {
		const outcome = resolvedOutcome(window, event.outcome === "aborted", undefined, () => ctx.hasPendingMessages());
		const drafts = closeDecisionWindow(window, outcome, true, ctx);
		if (outcome !== "continue") return { entries: [...event.entries, ...drafts] };
		// The continuation is both the fold's end marker and the only kept message from the whole exchange.
		// Entry-append is what makes the continuation runnable: after the model's answer the context ends on
		// an assistant message, so a bare { continue: true } would fail canContinue and silently do nothing.
		return {
			entries: [
				...event.entries,
				...drafts,
				{
					type: "custom_message",
					customType: CONTINUATION_MESSAGE_TYPE,
					content: continuationText(state.message || undefined),
					display: true,
					details: { exchangeId: window.exchangeId },
				},
			],
			continue: true,
		};
	}
	if (!isRunning() || state.interrupted) return undefined;
	// A prior boundary handler already booked this continuation (recovery plugin retry, scheduled
	// ordinary work): stacking a check on that turn would run the check while the booked work waits.
	// Let the booked turn run; normal duty resumes at the next boundary.
	if (event.continue) return undefined;
	// The run's newest row is a provider error and nobody booked a continuation: either a recovery
	// owner (pi-retry) exhausted its budget, or none is installed. "stop" leaves the error terminal —
	// nudging would restart a spent retry budget; "nudge" keeps the standalone bounded rescue. An
	// open window never reaches this gate: the close above already handled it (as a failed card).
	if (state.onError === "stop" && branchEndsWithAssistantError(ctx)) {
		ctx.ui.notify(
			"watchdog: run ended with a provider error and no recovery was booked — leaving it (piKit.watchdog.onError=stop)",
			"warning",
		);
		return undefined;
	}
	const spendNudge = await runCountdown(ctx);
	if (!spendNudge) return undefined;
	const exchangeId = getDecisionWindow()?.exchangeId;
	return {
		entries: [
			...event.entries,
			{
				type: "custom_message",
				customType: exchangeId === undefined ? CONTINUATION_MESSAGE_TYPE : DECISION_MESSAGE_TYPE,
				content: getLastCheckContent(),
				display: true,
				...(exchangeId === undefined ? { details: {} } : { details: { exchangeId } }),
			},
		],
		continue: true,
	};
}

export function askExternalCheck(): ExternalCheckAnswer | undefined {
	// EventEmitter drops handler return values, so the `answer` slot on the payload is the only
	// channel a synchronous listener can reply through.
	const event: ExternalCheckEvent = { nudgeCount: state.nudgeCount, maxNudges: state.maxNudges };
	getPi().events.emit(WATCHDOG_CHECK_EVENT, event);
	const answer = event.answer;
	if (!isRecord(answer)) return undefined;
	const decision = (answer as { decision?: unknown }).decision;
	if (decision !== "continue" && decision !== "done") return undefined;
	const message = (answer as { message?: unknown }).message;
	return { decision, message: typeof message === "string" && message.trim() ? message : undefined };
}

export function recordProactiveStop(stop: PendingProactiveStop) {
	getPi().appendEntry<DecisionCardData>(DECISION_ENTRY_TYPE, {
		exchangeId: stop.exchangeId,
		outcome: "stop",
		decision: stop.decision,
		reply: stop.reply,
		proactive: true,
		suspended: stop.suspended,
		nudgeCount: stop.nudgeCount,
		maxNudges: state.maxNudges,
		ts: Date.now(),
	});
}

export function markProactiveStop(stop: PendingProactiveStop) {
	getPi().sendMessage(
		{
			customType: STOP_MESSAGE_TYPE,
			content: "",
			display: false,
			details: { exchangeId: stop.exchangeId, toolCallId: stop.toolCallId },
		},
		{ triggerTurn: false },
	);
}

export function stopWatchdog(
	toolCallId: string,
	decision: StopDecision,
	note: string | undefined,
	ctx: ExtensionContext,
): AgentToolResult<unknown> {
	// The wrap-up chain: once per run. A child process that merely inherited the old env must not re-run
	// it — a stale wait-for or kill-session from a repeat firing kills the wrong pane. It arrives as
	// --pi-kit-watchdog-on-stop, so a process this session starts never sees it at all; env stays only for
	// manual use.
	const onStop = paneOnStop();
	if (onStop && !hasOnStopFired()) {
		setOnStopFired(true);
		// Write the pidfile HERE, not at session_start: the ON_STOP chain this spawn compares
		// its $PPID against the pidfile, and this process IS that $PPID. A session_start-time snapshot
		// went stale whenever the pi host replaced itself (reload, restart), so the guard compared a
		// dead pid against a live one and silently skipped the whole wrap-up. Writing at stop time
		// makes writer and $PPID the same process by construction — nothing to drift.
		const pidFile = panePidfile();
		if (pidFile) {
			try {
				writeFileSync(pidFile, `${process.pid}\n`);
			} catch {}
		}
		spawn("sh", ["-c", onStop], { stdio: "ignore", detached: true }).unref();
	}
	// Soft stop: in keep mode this only pauses us until the user talks again.
	teardown(ctx, false);
	publishStopped("ai-stop", isSuspended(), decision);
	const decisionWindow = getDecisionWindow();
	if (decisionWindow !== null) decisionWindow.suspended = isSuspended();
	if (decisionWindow === null) {
		setPendingProactiveStop({
			exchangeId: createExchangeId(),
			toolCallId,
			decision,
			reply: note,
			suspended: isSuspended(),
			nudgeCount: state.nudgeCount,
		});
	}
	return { content: [{ type: "text", text: "OK." }], details: {}, terminate: true };
}
