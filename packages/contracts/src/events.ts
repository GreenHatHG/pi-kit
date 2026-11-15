// Types for the EXISTING cross-extension watchdog events, verified against
// pi-watchdog src/constants.ts:120-131 and pi-extension-goal-mode index.ts:281-311.
//
// These are types only. Pi extensions communicate via runtime string events on
// pi.events; this package makes the names and payload shapes compile-time
// checked for workspace packages. Event names are deliberately NOT renamed yet.

/**
 * Payload the watchdog emits on the "watchdog:check" event before each model
 * check. A consumer extension (goal-mode) fills in `answer` synchronously —
 * EventEmitter drops handler return values, so the answer must be written onto
 * the event object, not returned.
 *
 * Answer semantics (verified from goal-mode):
 * - no answer from any consumer → the watchdog's built-in check runs as usual;
 * - { decision: "continue", message } → nudge with this exact message;
 * - { decision: "done" } → nothing to nudge about; the watchdog stops quietly.
 */
export interface WatchdogCheckEvent {
  /** Empty until a consumer fills it in synchronously during dispatch. */
  answer?: WatchdogCheckAnswer;
}

export interface WatchdogCheckAnswer {
  decision: "continue" | "done";
  /** Required with "continue": the nudge text, e.g. the exact gap description. */
  message?: string;
}

/** Event name constant — must stay in sync with pi-watchdog constants.ts. */
export const WATCHDOG_CHECK_EVENT = "watchdog:check";

/**
 * Data emitted on "watchdog:stopped" when the watchdog gives up (nudge cap
 * hit). For goal-mode this is a FAILURE signal feeding deadStreak accounting,
 * not a neutral "stopped" notice. The watchdog has already recorded the stop
 * on the session transcript (STOP_MESSAGE_TYPE) before emitting this.
 */
export interface WatchdogStoppedData {
  /** Reason the watchdog stopped; JSON-logged by goal-mode. */
  reason?: string;
  [key: string]: unknown;
}

/** Event name constant — must stay in sync with pi-watchdog constants.ts. */
export const WATCHDOG_STOPPED_EVENT = "watchdog:stopped";
