/**
 * Main-session cleanup: a pane lives on the shared pi-sub tmux server, so it is not a child of this
 * pi process and nothing kills it when we die. An orphan keeps running commands with nobody watching.
 *
 * quit / new / resume / fork reap: on quit pi turns SIGTERM and SIGHUP into runtimeHost.dispose(),
 * which emits reason "quit", and after new/resume/fork the pane's owner id belongs to no live
 * session. reload does NOT reap: the parent process stays alive.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { killSubagentSession, listSubagentSessions } from "../core/tmux";
import { onEvent } from "../registry";

const REAP_REASONS = new Set(["quit", "new", "resume", "fork"]);

interface ReapCtx {
	sessionManager: { getSessionId(): string };
	ui: { notify(text: string, level: string): void };
}

async function reapOwnSubagents(parentSessionId: string, ctx: ReapCtx): Promise<void> {
	// [] also when no tmux server runs
	const sessions = await listSubagentSessions(parentSessionId);
	if (sessions.length === 0) return;
	let killed = 0;
	for (const session of sessions) {
		const r = await killSubagentSession(session);
		if (r.code === 0) killed++;
	}
	if (killed > 0) {
		// without this the user only sees their /attach overlay blink out
		ctx.ui.notify(`Closed ${killed} sub-agent pane(s) started by this session.`, "info");
	}
}

export function setupSubagentReaper(pi: ExtensionAPI): void {
	onEvent(
		pi,
		"session_shutdown",
		{
			where: "session/reap.ts:reap own sub-agents",
			note: "When this main session quits or is replaced, kill the sub-agent panes it started, so no orphan pane keeps running commands",
		},
		async (event: unknown, ctx: unknown) => {
			const { reason } = event as { reason: string };
			if (!REAP_REASONS.has(reason)) return;
			try {
				await reapOwnSubagents((ctx as ReapCtx).sessionManager.getSessionId(), ctx as ReapCtx);
			} catch {
				/* a failed cleanup must not break the shutdown */
			}
		},
	);
}
