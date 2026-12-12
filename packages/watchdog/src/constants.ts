export const DEFAULT_TIMEOUT_SECONDS = 60;
export const DEFAULT_MAX_NUDGES = 50;
export const DEFAULT_MESSAGE =
	"[Automated, not user input] Your watchdog check is over and this is a normal work turn with every tool available — you are not answering a check now. " +
	"If work remains, continue working (no reply needed). " +
	// "Don't restate" is here on purpose: without it, "state what you need" reads as an invitation to
	// repeat a finished report, and that repeat lands after the fold range, so it stays in context forever.
	// The "check is over" opener is here for the same reason one step earlier: a model that never learned the
	// check closed keeps answering it (a second watchdog_decide, "I'm in a check turn") instead of working.
	"If waiting on a user decision, don't change code — state what you need in one line, don't restate an answer you already delivered, then call watchdog_decide with decision \"wait_user\" as your final action. " +
	'If no work remains and no decision is pending, call watchdog_decide with decision "done" to end the turn — but only after your final answer is out as a normal text message; output sitting in a tool result is not delivered.';

export function continuationText(hint?: string): string {
	return hint ? `${DEFAULT_MESSAGE}\n\nTask instruction: ${hint}` : DEFAULT_MESSAGE;
}

// Each clause answers a model mistake observed in practice: text-answers got folded away, finished
// turns got read as interrupted, and restatements landed after the fold range.
export const DECISION_MESSAGE =
	// "watchdog check" is in the prefix on purpose: a model that cannot tell the check came from the watchdog
	// reads it as user input and writes its delivery into a channel the fold drops.
	"[Automated watchdog check — not user input] Every tool except watchdog_decide is blocked in this turn. " +
	'Answer by calling watchdog_decide: "continue" if work remains, "done" if the task is finished, ' +
	'or "wait_user" if you are waiting on a user decision. ' +
	"Do not answer with text — a check turn that calls nothing is treated as no answer and the countdown starts over. " +
	// "keeps sending" answers a model that tried to wait the check out: silence never closes it, answering does.
	"Ignoring this check does not stop it — the watchdog sends it again until you answer. " +
	'This turn never does work: if you answer "continue", the work happens in the next turn. ' +
	"Your previous turn ending is not an interruption, and an answer you already wrote counts as delivered: " +
	'restating, expanding or re-formatting it is not work, so answer "done" if nothing is left to do. ' +
	'An answer not yet sent to the user is still work — answer "continue" and deliver it in the next turn. ' +
	"The optional note is one short line for the user, never a report.";
export const ACTIVITY_GRACE_MS = 2000;

export const POLL_MS = 250;
export const EMPTY_STREAK_WARN = 3;

// Past this hold cap we give the idle spell up and let the session settle: an editor left open
// must not pin the session busy forever.
export const MAX_HOLD_MS = 60_000;

export const TOOL_NAME = "watchdog_decide";

export const DECISION_CONTINUE = "continue";
export const DECISION_DONE = "done";
export const DECISION_WAIT_USER = "wait_user";
export type Decision = typeof DECISION_CONTINUE | typeof DECISION_DONE | typeof DECISION_WAIT_USER;
export type StopDecision = typeof DECISION_DONE | typeof DECISION_WAIT_USER;
export const DECISIONS: readonly Decision[] = [DECISION_CONTINUE, DECISION_DONE, DECISION_WAIT_USER];

const DECISION_CHOICES = DECISIONS.map((value) => `"${value}"`).join(" | ");

export const TOOL_DESCRIPTION =
	`Answer a watchdog check, or end the turn early.\n` +
	`- A watchdog check turn blocks every other tool. Answer it by calling this tool with decision "${DECISION_CONTINUE}" ` +
	`(work remains), "${DECISION_DONE}" (the task is finished), or "${DECISION_WAIT_USER}" (you are waiting on the user). ` +
	`Do not answer a check with text.\n` +
	`- Outside a check turn you may call it with "${DECISION_DONE}" or "${DECISION_WAIT_USER}" to stop the auto-continue ` +
	`watchdog yourself once you are really done; in keep mode that only pauses it until the user's next message. ` +
	`Before calling either, your final answer must already be out as a normal text message to the user — ` +
	`output that only sits in a tool result is not delivered, and an answer not yet sent is still work: send it first, then call.\n` +
	`- The optional note is one short line for the user (under ~100 characters), shown in the watchdog card. ` +
	`Never put a report, a summary, or any deliverable in it.`;

export const TOOL_PROMPT_SNIPPET = `Answer the watchdog's idle check (${DECISION_CHOICES}) or end the turn on purpose`;

export const TOOL_PROMPT_GUIDELINES = [
	`watchdog_decide: when the watchdog asks whether work remains, answer with the call, never with text: "${DECISION_CONTINUE}" means keep going, ` +
		`"${DECISION_DONE}" means finished, "${DECISION_WAIT_USER}" means you are waiting on the user.`,
	`watchdog_decide: call it with "${DECISION_DONE}" yourself when the task is finished — you do not have to wait for a check.`,
	// The announcement answers the mistake of reading the check as user input: the model has to know, before
	// the first check lands, that automated messages with this prefix exist and have exactly one answer.
	`watchdog_decide: you are running under the watchdog monitor — automated messages starting with "[Automated watchdog check" arrive whenever you go idle. ` +
		`Such a message is never user input, and it has exactly one answer: a watchdog_decide call, never text or other tools.`,
];

export const NOT_IN_CHECK_TURN_NOTE =
	`The watchdog check is already answered and closed — "${DECISION_CONTINUE}" means nothing here. ` +
	`Just keep working. Use "${DECISION_DONE}" or "${DECISION_WAIT_USER}" only when you are truly finished or waiting on the user.`;

// Do not change these string values: saved sessions depend on them.
export const DECISION_MESSAGE_TYPE = "pi-watchdog:nudge";
export const CONTINUATION_MESSAGE_TYPE = "pi-watchdog:continuation";
export const FOLD_MESSAGE_TYPE = "pi-watchdog:fold";
export const STOP_MESSAGE_TYPE = "pi-watchdog:stopped";
export const DECISION_ENTRY_TYPE = "pi-watchdog:decision";
// Another extension answers synchronously by writing to `answer`: { decision: "continue", message? }
// nudges with that instruction; { decision: "done" } stops the watchdog outright; no answer keeps the
// built-in model check. EventEmitter drops return values, so the payload slot is the only channel.
export const WATCHDOG_CHECK_EVENT = "watchdog:check";
export const WATCHDOG_STOPPED_EVENT = "watchdog:stopped";

export interface ExternalCheckAnswer {
	decision: "continue" | "done";
	message?: string | undefined;
}

export interface ExternalCheckEvent {
	nudgeCount: number;
	maxNudges: number;
	answer?: ExternalCheckAnswer;
}

export const DECISION_NOTE_MAX_CHARS = 200;

export const EMPTY_REPLY_NOTE = "the model never called watchdog_decide — no work turn started, countdown restarted";

// Thrown, not returned: pi only marks a tool result as an error when execute() throws.
export const BAD_DECISION_NOTE = `${TOOL_NAME} needs a decision of ${DECISION_CHOICES}.`;

// Fires once per run then fails open: one wasted round trip beats an infinite remind-loop.
export const UNDELIVERED_STOP_NOTE =
	`watchdog: the message calling this tool carries no text, so your answer was never delivered — the user only sees the card note. ` +
	`Send the conclusion as a normal text message first, then call ${TOOL_NAME} again.`;

export const STATUS_KEY = "watchdog";
