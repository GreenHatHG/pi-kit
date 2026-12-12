// once: watchdog_decide shuts the watchdog down.
// keep: watchdog_decide only puts it to sleep; the user's next message resumes it.
export type WatchdogMode = "once" | "keep";

export interface ModePolicy {
	sleepsOnAiStop: boolean;
	resumesOnUserMessage: boolean;
	startNotice: string;
}

export const MODE_POLICY: Record<WatchdogMode, ModePolicy> = {
	once: { sleepsOnAiStop: false, resumesOnUserMessage: false, startNotice: "" },
	keep: { sleepsOnAiStop: true, resumesOnUserMessage: true, startNotice: "keep mode, " },
};

export function modeFromKeepAlive(keepAlive: boolean): WatchdogMode {
	return keepAlive ? "keep" : "once";
}
