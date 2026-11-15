// Enabler layer: how monitoring gets turned on and off by humans — the /watchdog
// command and the PI_WATCHDOG env auto-start. Everything else (core timer, policy
// handlers) lives elsewhere; this module only decides "on, off, or status".

import type { ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { parseConfig, parseEnvConfig } from "./config.ts";
import { startWatchdog } from "./start.ts";
import { isRunning, setActiveCtx, state } from "./state.ts";
import { isRestoredReason } from "./utils.ts";

/** Session opened: auto-start when the env var asks for it. */
export function onSessionStart(event: SessionStartEvent, ctx: ExtensionContext) {
	// Reload means a manual hot-reload mid-session: the watchdog was already shut down for it, and
	// auto-restarting here would count down on a session that did no work yet. /watchdog starts it again.
	if (event.reason === "reload") {
		if (parseEnvConfig()?.ok) {
			ctx.ui.notify("watchdog: not auto-started after reload; /watchdog to restart", "info");
		}
		return;
	}
	const envConfig = parseEnvConfig();
	if (envConfig?.ok && !isRunning()) {
		// Env start and the manual command share startWatchdog; folding is handled by the context hook either way.
		startWatchdog(
			ctx,
			envConfig.timeoutSeconds,
			envConfig.message ?? "", // Extra instruction only; the trigger line never changes.
			envConfig.maxNudges,
			envConfig.keepAlive,
			isRestoredReason(event.reason), // Resumed sessions wait for the first agent_settled.
		);
	} else {
		// Env var set but bad: say why, don't skip silently.
		const raw = process.env.PI_WATCHDOG?.trim();
		if (raw && raw !== "0" && raw !== "false" && raw !== "1" && raw !== "true") {
			const r = parseConfig(raw);
			if (!r.ok) {
				ctx.ui.notify(
					`watchdog: bad PI_WATCHDOG (${r.error}), not started. Usage: PI_WATCHDOG="timeout=30 max=100 message=continue mode=keep"`,
					"warning",
				);
			}
		}
	}
}

