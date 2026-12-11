import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensureTerminalInputListener, teardown } from "./countdown.ts";
import { registerDecideTool } from "./decide-tool.ts";
import { MODE_POLICY, modeFromKeepAlive } from "./mode.ts";
import { hasMessages } from "./run-scan.ts";
import { isToolRegistered, setActiveCtx, setLastMistake, setOnStopFired, setToolRegistered, state } from "./state.ts";
import { publishState, renderStatus } from "./status.ts";

/** Start watching: register the tool on first use, reset settings, then arm or wait. */
export function startWatchdog(
	ctx: ExtensionContext,
	timeoutSeconds: number,
	message: string,
	maxNudges?: number,
	keepAlive = false,
	restored = false,
) {
	// Register the tool on first start only: sessions without monitoring don't send it, saving tokens.
	// Once registered we never remove it, so the tools list stays stable for the prompt cache.
	if (!isToolRegistered()) {
		setToolRegistered(true);
		registerDecideTool();
	}
	// Allow a restart while running: reset settings and counters.
	// Skip the brief running=false on purpose, so integrations don't think we finished and ring a bell.
	// Pass the current ctx: after session replacement activeCtx is the stale previous-session context.
	// Restarting: stop hard, and don't tell others we stopped (the run keeps going).
	teardown(ctx, true, false);
	state.mode = modeFromKeepAlive(keepAlive);
	state.status = "running";
	state.timeoutMs = timeoutSeconds * 1000;
	state.message = message;
	if (maxNudges !== undefined) state.maxNudges = maxNudges;
	state.nudgeCount = 0;
	setOnStopFired(false); // A fresh run may fire the stop hook once again.
	setLastMistake(undefined); // a fresh run starts clean; a stale note would misname its first check
	setActiveCtx(ctx);
	ensureTerminalInputListener(ctx);
	// Paint the initial status line even while idle (⏱▶): the old ticker did this every second.
	renderStatus(ctx);

	// v3.1: no timer to arm here — the countdown runs in the agent_before_settle boundary, which only
	// fires after a real run ends. A brand-new session has no work turn behind it anyway. A restored
	// one (resume/fork) does carry old history, but none of it is real work, so the boundary skips its
	// first idle spell too (state.restored); the notice keeps that visible to the user.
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
