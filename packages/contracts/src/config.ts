// Shared pi-kit settings, read from the GLOBAL settings.json under the `piKit` key
// (~/.pi/agent/settings.json; project-level piKit overrides are deliberately not read).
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

export interface RunLimitKitConfig {
	/** Minutes per exchange before the overrun notice; 0 disables. */
	maxrunMinutes?: number | undefined;
	/** Consecutive identical-thinking repetitions before the loop breaker; 0 disables. */
	maxrep?: number | undefined;
	/** Consecutive identical tool calls with identical output before the breaker; 0 disables. */
	maxcall?: number | undefined;
	/** Extra line glued after the breaker/overrun notices. */
	message?: string | undefined;
}

export interface BashGuardKitConfig {
	enabled?: boolean | undefined;
	/** Scan-root pre-block (dangerous command shapes). */
	scanBlock?: boolean | undefined;
	/** One-time [BASH OUTPUT DISCIPLINE] injection. */
	hint?: boolean | undefined;
	/** Tool-call argument validation. */
	argGuard?: boolean | undefined;
	/** Silent same-shape tool-loop breaker. */
	streakBlock?: boolean | undefined;
	/** Process-output byte limit per tier; 0 = no limit for that tier. */
	maxBytes?: number | undefined;
	previewHead?: number | undefined;
	previewTail?: number | undefined;
	errorTail?: number | undefined;
	payloadMaxBytes?: number | undefined;
}

export interface CommitGuardKitConfig {
	enabled?: boolean | undefined;
	maxFiles?: number | undefined;
	maxLines?: number | undefined;
	/** gitignore-style patterns ignored when counting (lockfiles, bundles, ...). */
	ignorePaths?: string[] | undefined;
	coach?: boolean | undefined;
}

export interface MetricsKitConfig {
	enabled?: boolean | undefined;
}

export interface QmdIndexKitConfig {
	/** Whitespace-split argv used to invoke qmd, e.g. ["enclave", "unboxexec", "--", "qmd"]. */
	command?: string[] | undefined;
}

export interface TmuxSubagentKitConfig {
	advisorEnabled?: boolean | undefined;
	/** Model id for advisor sub-agents; the runtime advisor panel still wins. */
	advisorModel?: string | undefined;
	/** Main models that turn the advisor off; "*" wildcard, with or without the provider. */
	advisorDisabledModels?: string[] | undefined;
	/** Advisor assistant-message rounds before a forced submit_verdict turn; 0 = unlimited (30-min timeout still applies). */
	advisorMaxRounds?: number | undefined;
	/** false = verification off as a whole: gate inert and the tool deactivated (not exposed to the model) at session start. A trusted project's .pi/settings.json overrides the global value. */
	verificationEnabled?: boolean | undefined;
	verificationMinChangedFiles?: number | undefined;
	/** Entry file of the web-access extension checkout; its directory is loaded in panes. */
	webAccessEntry?: string | undefined;
}

export interface PiKitConfig {
	watchdog?: WatchdogKitConfig | undefined;
	runlimit?: RunLimitKitConfig | undefined;
	bashguard?: BashGuardKitConfig | undefined;
	commitguard?: CommitGuardKitConfig | undefined;
	metrics?: MetricsKitConfig | undefined;
	qmdindex?: QmdIndexKitConfig | undefined;
	tmuxsubagent?: TmuxSubagentKitConfig | undefined;
}
