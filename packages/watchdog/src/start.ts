import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureTerminalInputListener, teardown } from "./countdown.ts";
import { registerDecideTool } from "./decide-tool.ts";
import { MODE_POLICY, modeFromKeepAlive } from "./mode.ts";
import { hasMessages } from "./run-scan.ts";
import { isToolRegistered, setActiveCtx, setLastMistake, setOnStopFired, setToolRegistered, state } from "./state.ts";
import { publishState, renderStatus } from "./status.ts";

export function startWatchdog(
	ctx: ExtensionContext,
	timeoutSeconds: number,
	message: string,
	maxNudges?: number,
	keepAlive = false,
	restored = false,
) {
	// Register once and never remove: the tools list must stay stable for the prompt cache.
	if (!isToolRegistered()) {
		setToolRegistered(true);
		registerDecideTool();
	}
	// Restarting: stop hard and don't tell others (the run keeps going); skip the brief
	// running=false blip so integrations don't read it as finished.
	teardown(ctx, true, false);
	state.mode = modeFromKeepAlive(keepAlive);
	state.status = "running";
	state.timeoutMs = timeoutSeconds * 1000;
	state.message = message;
	if (maxNudges !== undefined) state.maxNudges = maxNudges;
	state.nudgeCount = 0;
	setOnStopFired(false);
	setLastMistake(undefined);
	setActiveCtx(ctx);
	ensureTerminalInputListener(ctx);
	renderStatus(ctx);

	// v3.1: no timer to arm — the countdown runs in the agent_before_settle boundary, which only
	// fires after a real run ends. A restored session (resume/fork) skips its first idle spell too.
	state.restored = restored;
	if (restored) {
		ctx.ui.notify(
			"watchdog: restored session, waiting for real work; countdown starts after the AI's first run",
			"info",
		);
	} else if (!hasMessages(ctx)) {
		ctx.ui.notify("watchdog: session has no messages yet; countdown starts after the AI's first run", "info");
	}

	ctx.ui.notify(
		`watchdog: monitoring started (${MODE_POLICY[state.mode].startNotice}nudge after ${timeoutSeconds}s idle, up to ${state.maxNudges} times)`,
		"info",
	);
	publishState();
}
