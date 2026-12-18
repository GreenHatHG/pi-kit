// Shared pi-kit settings, read from settings.json under the `piKit` key
// (global ~/.pi/agent/settings.json, project .pi/settings.json; pi merges both).
// A plugin reads only its own section: a section set for a plugin that is not
// installed is simply never read, so the file is safe to share and pre-configure.

export type WatchdogOnErrorPolicy = "nudge" | "stop";

export interface WatchdogKitConfig {
	/**
	 * What the watchdog does when a run's newest assistant row is a provider error and no
	 * boundary handler booked a continuation (a recovery owner such as pi-retry would book one
	 * while retries are pending; nothing booked means retries are exhausted or no owner exists).
	 * - "nudge" (default): standalone behavior — the countdown retries, bounded by maxNudges.
	 * - "stop": a recovery plugin owns retryable errors — yield, the run settles as terminal.
	 *   Set this in profiles where pi-retry is installed, so a spent retry budget is never
	 *   restarted. pi-retry must load before the watchdog in `packages` for its booking to be
	 *   visible here.
	 */
	onError?: WatchdogOnErrorPolicy | undefined;
}

export interface PiKitConfig {
	watchdog?: WatchdogKitConfig | undefined;
}
