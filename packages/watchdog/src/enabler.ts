import type { ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { parseConfig, parseEnvConfig } from "./config.ts";
import { paneConfig } from "./pane.ts";
import { startWatchdog } from "./start.ts";
import { isRunning } from "./state.ts";
import { isRestoredReason } from "./utils.ts";

export function onSessionStart(event: SessionStartEvent, ctx: ExtensionContext) {
	// No auto-restart after reload: no real work happened between reloads; /watchdog restarts it.
	if (event.reason === "reload") {
		if (parseEnvConfig()?.ok) {
			ctx.ui.notify("watchdog: not auto-started after reload; /watchdog to restart", "info");
		}
		return;
	}
	const envConfig = parseEnvConfig();
	if (envConfig?.ok && !isRunning()) {
		startWatchdog(
			ctx,
			envConfig.timeoutSeconds,
			envConfig.message ?? "",
			envConfig.maxNudges,
			envConfig.keepAlive,
			isRestoredReason(event.reason),
		);
	} else {
		const raw = paneConfig();
		if (raw && raw !== "0" && raw !== "false" && raw !== "1" && raw !== "true") {
			const r = parseConfig(raw);
			if (!r.ok) {
				ctx.ui.notify(
					`watchdog: bad start config (${r.error}), not started. Usage: /watchdog timeout=30 max=100 message=continue mode=keep, or the PI_WATCHDOG env var / --pi-kit-watchdog-config flag with the same tokens.`,
					"warning",
				);
			}
		}
	}
}
