import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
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
import { decisionOutcome, lastAssistantTextFromBranch } from "./run-scan.ts";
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
 * Close the decision turn at the settle boundary (v3.1): the boundary is the primary closer for every
 * outcome. An answered "continue" becomes the in-band continuation (entry draft + `continue: true`); a
 * stop, superseded, failed or empty check closes with its fold marker and history card as entry drafts.
 * onAgentSettled stays only as the fallback closer for runs that never reach the boundary (real pi skips
 * it when a run was aborted) plus the countdown re-arm.
 *
 * The turn was cut short by pi, not by us: the tool result carries `terminate: true`, so pi skips the
 * follow-up model call and no abort is fired. Nothing here has to clean up after a phantom row.
 */
export async function onAgentSettled(_event: AgentSettledEvent, ctx: ExtensionContext) {
	const window = getDecisionWindow();
	if (window !== null) {
		// Fallback close for runs that never reached the boundary (real pi skips it when a run was
		// aborted): here the session IS idle, so the idle check applies again — it is the superseded
		// signal this path lost when the boundary took over.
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
	// No re-arm here (v3.1): the countdown lives in the boundary handler. This settled hook is only the
	// fallback closer for runs that never reached it (aborted runs skip the boundary in real pi) — and
	// after an aborted run the interrupted flag correctly suppresses the next countdown on its own.
}

/**
 * What ended the decision turn, computed ONCE from every signal: the boundary's run outcome (aborted =
 * ESC), pending messages, and the window flags. Both the close-out drafts and the continuation decision
 * must read the same value — computing superseded after the close-out (the first 3b-1 draft) let an
 * aborted boundary record a "continue" card with no fold marker and a wrongly reset streak.
 *
 * `checkIdle` is the ctx.isIdle() read, passed in because the two paths disagree on it: at the boundary
 * the run is still active (idle is false for the WHOLE dispatch, so reading it there would void every
 * clean close), while the settled fallback runs after the session went idle, where it is meaningful.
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
 * handler (primary) and onAgentSettled (fallback): one close-out, so cards, fold markers and streak
 * accounting cannot drift between the two paths. `outcome` is computed by the caller via
 * resolvedOutcome() BEFORE this runs — drafts and continuation both follow that one value.
 *
 * `asDrafts` selects the channel: true → entry drafts the caller returns from `agent_before_settle`
 * (committed by pi in order, continuation last); false → direct `pi.sendMessage`/`appendEntry` calls
 * from `agent_settled`, where the boundary never fired and the run is already over.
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
		// A check answered with text but no tool call is a mistake too: the model wrote its delivery into a
		// channel the watchdog ignores, so the answer never counted. No tool_call hook fires for prose, so
		// scan the branch: the run that just ended is the tip, its newest assistant row IS this turn's.
		if (outcome === "empty" && window.mistake === undefined && lastAssistantTextFromBranch(ctx) !== undefined) {
			window.mistake = `answered with text instead of calling ${TOOL_NAME} — text is not an answer`;
		}
		// A mistake (wrong tool, text-only answer) rides into the next check's prompt, so the model sees what
		// it did wrong; kept only for an empty check, or the note would outlive the exchange it explains —
		// an answered check folds whole, so its evidence is gone and the note would dangle without a referent.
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
 * The v3.1 boundary handler — the watchdog's whole idle engine, in-band. Two roles, in one dispatch:
 *
 * 1. Close an open decision window (a check turn that just ended): every outcome closes here. An
 *    answered "continue" becomes the continuation entry draft + `continue: true`; stop/superseded/
 *    failed/empty become fold-marker + card drafts and the session settles.
 * 2. Run the countdown: no window open + watchdog running + the run actually ended → block in-band
 *    (the host awaits us) in the poll loop until the idle timeout elapses, then append the nudge entry
 *    and return `continue: true` — the check turn STARTS from the boundary. No out-of-band sends, no
 *    timers, no waitingForIdle: the boundary only fires when the run truly ended, so the "timer ran
 *    out while busy" race cannot exist in-band.
 *
 * A stop answer ("done"/"wait_user") reaches the close path with the watchdog already torn down
 * (stopWatchdog soft-stopped before the turn ended), so "an open decision window" gates the close, not
 * liveness — but the COUNTDOWN only runs when the watchdog is actually running.
 *
 * The superseded test cannot read ctx.isIdle() here: the run is still active for the whole boundary
 * dispatch (the session only goes idle when agent_settled fires), so the ESC/interjection signals that
 * used to ride on idle state are read from the run outcome and the window flags instead. The countdown
 * loop likewise never consults isIdle() — it owns the wait by construction.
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
	// No decision window: a normal work turn just ended. This is where the idle countdown lives (v3.1).
	if (!isRunning() || state.interrupted) return undefined;
	// Run the in-band countdown; it spends the nudge budget, asks external checkers, and either opens
	// the decision window (model check) or not (external continue). Anything other than "spend a nudge"
	// lets the session settle (return undefined).
	const spendNudge = await runCountdown(ctx);
	if (!spendNudge) return undefined;
	// The entry: appended as a draft so it lands in the transcript AND makes the next turn runnable
	// (canContinue). An open window means a model check (nudge type, exchangeId for folding); no window
	// means an external checker's instruction (continuation type, which folding keeps whole).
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

// ---------- external stop contracts (moved from decide-tool.ts) ----------

/**
 * Write the history card for an AI-initiated stop taken outside a decision turn.
 *
 * A check leaves a trace on the timeline by itself (its hint, its reply, its result card). A proactive
 * stop has no check behind it, so without this row the watchdog goes quiet with nothing on screen but
 * the status bar blinking off — the user cannot tell the AI finished on purpose from the plugin dying.
 * A history record, so it stays readable in `/tree` and never enters the model context.
 */
export function recordProactiveStop(stop: PendingProactiveStop) {
	getPi().appendEntry<DecisionCardData>(DECISION_ENTRY_TYPE, {
		// The card and the fold marker share one id, so a card can be read next to the range it explains.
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

/**
 * Write the marker that closes a proactive stop's fold range.
 *
 * Sent after the run rather than from the tool: a `pi.sendMessage` from a running tool defers to
 * turn_end, which is too late — the wrap-up text the AI wrote after the tool call sits queued in front
 * of it, and would end up on the wrong side of the range. Written here, the marker lands last, naming
 * the tool call so folding can find the range without depending on the order it was saved in.
 */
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

/**
 * The "stop" half of the tool, shared by a check answer and a proactive stop: soft-stop, remember what it
 * was (proactive stops are recorded once the run settles, so the AI's wrap-up lands inside the folded
 * range), then end the turn with a terminating tool result.
 *
 * `terminate: true` is what `ctx.abort()` used to do here: pi skips the follow-up model call after this
 * batch, so no further moves ride along. Unlike an abort it never throws, so pi writes no synthesized
 * "request ended" row. It does not erase text the model already streamed — a tool call only runs after its
 * assistant message is complete — but that text stays inside the proactive stop's fold range either way, so
 * nothing extra is paid for keeping it.
 */
export function stopWatchdog(
	toolCallId: string,
	decision: StopDecision,
	note: string | undefined,
	ctx: ExtensionContext,
): AgentToolResult<unknown> {
	// PI_WATCHDOG_ON_STOP hook: run an external command when the AI stops the watchdog, e.g. touch an exit file or `tmux wait-for -S done` for a parent (subagent) to wait on.
	// Once per run: a second stop (or a child process inheriting this env re-running the chain, e.g.
	// a test suite spawned by a sub-agent) must not re-run it — a stale wait-for or kill-session
	// from a repeat firing kills the wrong pane.
	const onStop = process.env.PI_WATCHDOG_ON_STOP?.trim();
	if (onStop && !hasOnStopFired()) {
		setOnStopFired(true);
		// Stamp the flight recorder so a "mystery SIGHUP + exit=98" can be attributed after the fact.
		const dbg = process.env.PI_SUBAGENT_DEBUG?.trim();
		if (dbg) {
			try {
				appendFileSync(dbg, `${new Date().toISOString()} ON_STOP fired (watchdog stop path: ${toolCallId})\n`);
			} catch {}
		}
		// Write the pidfile HERE, not at session_start: the ON_STOP chain this spawn creates compares
		// its $PPID against the pidfile, and this process IS that $PPID. A session_start-time snapshot
		// went stale whenever the pi host replaced itself (reload, restart), so the guard compared a
		// dead pid against a live one and silently skipped the whole wrap-up. Writing at stop time
		// makes writer and $PPID the same process by construction — nothing to drift.
		const pidFile = process.env.PI_WATCHDOG_PIDFILE?.trim();
		if (pidFile) {
			try {
				writeFileSync(pidFile, `${process.pid}\n`);
			} catch {}
		}
		spawn("sh", ["-c", onStop], { stdio: "ignore", detached: true }).unref();
	}
	// Soft stop: in keep mode this only pauses us until the user talks again.
	teardown(ctx, false);
	// Always announce "the AI declared done" — keep mode's nap is only a monitoring detail, and a
	// consumer (e.g. a verification gate) must see the done signal even when the watchdog sleeps on.
	publishStopped("ai-stop", isSuspended());
	// Capture the nap now: a user message between here and agent_settled resumes us, and the card
	// would read fresh state instead of the state the stop actually left.
	const decisionWindow = getDecisionWindow();
	if (decisionWindow !== null) decisionWindow.suspended = isSuspended();
	if (decisionWindow === null) {
		// No check turn: hold the record until the run settles. The marker has to be the last row of the turn
		// it closes, and the card describes a stop that is over.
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
