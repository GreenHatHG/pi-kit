// Wire protocol shared by pi-kit extensions. A second package consuming a name is
// what earns it a place here; single-package strings stay with their owner.
// Do not change these string values: saved sessions depend on them.

// Session transcript message types emitted by pi-watchdog. run-limit freezes its
// work clock on nudge and unfreezes on the terminal markers.
export const DECISION_MESSAGE_TYPE = "pi-watchdog:nudge";
export const CONTINUATION_MESSAGE_TYPE = "pi-watchdog:continuation";
export const FOLD_MESSAGE_TYPE = "pi-watchdog:fold";
export const STOP_MESSAGE_TYPE = "pi-watchdog:stopped";

// Extension bus event names (pi.events, not transcript).
export const WATCHDOG_CHECK_EVENT = "watchdog:check";
export const WATCHDOG_STOPPED_EVENT = "watchdog:stopped";

// Another extension answers synchronously by writing to `answer`: EventEmitter drops
// handler return values, so the payload slot is the only channel.
export interface ExternalCheckAnswer {
	decision: "continue" | "done";
	message?: string | undefined;
}

export interface ExternalCheckEvent {
	nudgeCount: number;
	maxNudges: number;
	answer?: ExternalCheckAnswer | undefined;
}

// Payload of WATCHDOG_STOPPED_EVENT. `decision` separates a model-declared wait_user
// stop from a real done — listeners must not treat a deliberate wait as completion.
export interface WatchdogStoppedPayload {
	reason?: string | undefined;
	decision?: "done" | "wait_user" | undefined;
	[key: string]: unknown;
}
