// Event names must stay in sync with pi-watchdog constants.ts.
// A consumer fills `answer` synchronously — EventEmitter drops handler return
// values, so the answer must be written onto the event object, not returned.
// No answer → the built-in model check runs; { decision: "continue", message }
// → nudge with that message; { decision: "done" } → the watchdog stops quietly.
export interface WatchdogCheckEvent {
  answer?: WatchdogCheckAnswer;
}

export interface WatchdogCheckAnswer {
  decision: "continue" | "done";
  message?: string;
}

export const WATCHDOG_CHECK_EVENT = "watchdog:check";

// A FAILURE signal for goal-mode's deadStreak accounting, not a neutral notice.
// The watchdog records the stop on the session transcript before emitting this.
export interface WatchdogStoppedData {
  reason?: string;
  [key: string]: unknown;
}

export const WATCHDOG_STOPPED_EVENT = "watchdog:stopped";
