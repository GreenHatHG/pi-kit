import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { captureSubagentPane, listSubagentSessions } from "../core/tmux";
import { onEvent } from "../registry";
import { manualAttachCmd, openAttach, overlayAvailable, popupMsg } from "./attach-open";

async function listLine(session: string): Promise<string> {
	const cap = await captureSubagentPane(session);
	const lines =
		cap.code === 0
			? cap.stdout
					.trim()
					.split("\n")
					.map((line) => line.trim())
					.filter(Boolean)
			: [];
	// the main pane's bash-guard status line is not the sub-agent's progress
	const last = [...lines].reverse().find((line) => !/bash-guard/i.test(line)) ?? "";
	return `${session}${last ? `  │ ${last}` : "(no content yet)"}`;
}

async function pickSession(ctx: ExtensionCommandContext): Promise<void> {
	const sessions = await listSubagentSessions(ctx.sessionManager.getSessionId());
	if (sessions.length === 0) {
		ctx.ui.notify("No running sub-agents right now", "info");
		return;
	}
	const items = await Promise.all(sessions.map((s) => listLine(s)));
	const chosen = await ctx.ui.select("Running sub-agents (pick one to watch)", items);
	if (!chosen) return;
	const name = chosen.split(/\s/)[0];
	if (!name) return;
	const res = await openAttach(name);
	if (res.error) ctx.ui.notify(res.error, "error");
	else ctx.ui.notify(popupMsg(name, res.prefix ?? "Ctrl-b"), "info");
}

export function setupAttachCommand(pi: ExtensionAPI): void {
	// the argument-completion API gets no ExtensionCommandContext, so the session id is cached here;
	// the picker and the handler read ctx directly, so the current session always wins
	let currentSessionId: string | undefined;
	onEvent(
		pi,
		"session_start",
		{
			where: "ui/attach-command.ts:current-session filter",
			note: "Record the current main session ID so /attach argument completion shows only sub-agents from this conversation",
		},
		(_event: unknown, ctx: { sessionManager: { getSessionId(): string } }) => {
			currentSessionId = ctx.sessionManager.getSessionId();
		},
	);

	pi.registerCommand("attach", {
		description:
			"Watch this conversation's sub-agent in an overlay (live screen; prefix key d quits and does not affect the sub-agent); with no args, show a picker of running ones",
		getArgumentCompletions: async () => {
			const sessions = await listSubagentSessions(currentSessionId ?? "");
			return sessions.map((value) => ({ value, label: value, description: "watch this sub-agent" }));
		},
		handler: async (args, ctx) => {
			// not ctx.hasUI: in rpc mode it can be true while there is no terminal to show a popup on
			if (!overlayAvailable(ctx.mode)) {
				const name = args.trim();
				ctx.ui.notify(
					`Can't open an overlay in this mode; run it yourself: ${manualAttachCmd(name || undefined)}`,
					"info",
				);
				return;
			}

			const name = args.trim();
			if (!name) {
				await pickSession(ctx);
				return;
			}

			const sessions = await listSubagentSessions(ctx.sessionManager.getSessionId());
			if (!sessions.includes(name)) {
				ctx.ui.notify(
					`Session ${name} does not exist or already ended. Running: ${sessions.join(", ") || "(none)"}`,
					"warning",
				);
				return;
			}

			const res = await openAttach(name);
			if (res.error) {
				ctx.ui.notify(res.error, "error");
				return;
			}
			ctx.ui.notify(popupMsg(name, res.prefix ?? "Ctrl-b"), "info");
		},
	});
}
