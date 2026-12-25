import { spawn } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ProcessRole } from "../core/pane";
import { runTmux, SOCKET } from "../core/tmux";
import { onEvent } from "../registry";

export const USER_EXIT_CODE = 96;
export const NO_DELIVERABLE_EXIT_CODE = 98;

export function settledExitCode(
	aborted: boolean,
	artifactPath: string | undefined,
	detailsRequired = false,
): number | undefined {
	if (aborted) return undefined;
	if (artifactPath && existsSync(artifactPath) && statSync(artifactPath).size > 0) {
		if (!detailsRequired) return 0;
		const detailsPath = `${artifactPath.slice(0, artifactPath.lastIndexOf("/") + 1)}details.md`;
		if (existsSync(detailsPath) && statSync(detailsPath).size > 0) return 0;
	}
	return NO_DELIVERABLE_EXIT_CODE;
}

export function shouldRecordUserExit(reason: string | undefined, exitFile: string | undefined): boolean {
	return reason === "quit" && (!exitFile || !existsSync(exitFile));
}

function signalDone(done: string | undefined): void {
	if (!done) return;
	const child = spawn("tmux", ["-L", SOCKET, "wait-for", "-S", done], {
		env: { ...process.env, TMUX: "" },
		stdio: "ignore",
		detached: true,
	});
	child.on("error", () => {});
	child.unref();
}

function sessionFromDone(done: string | undefined): string | undefined {
	return done?.endsWith("-done") ? done.slice(0, -"-done".length) : undefined;
}

function writeExit(role: ProcessRole, code: number): void {
	if (role.exitFile) {
		try {
			writeFileSync(role.exitFile, `${code}\n`);
		} catch {
			/* the pane-died hook still releases the waiter */
		}
	}
	signalDone(role.done);
}

/** Completion without watchdog: settle is final unless the user aborted the turn. */
export function setupSubagentCompletion(pi: ExtensionAPI, role: ProcessRole): void {
	if (role.kind !== "sub") return;

	let finished = false;
	const finish = (code: number): void => {
		if (finished) return;
		finished = true;
		writeExit(role, code);
	};

	if (!role.watchdog) {
		onEvent(
			pi,
			"agent_settled",
			{
				where: "session/completion.ts:settle",
				note: "A non-aborted settle closes a no-watchdog pane when its deliverable exists",
			},
			(event: unknown) => {
				const aborted = (event as { aborted?: boolean } | undefined)?.aborted === true;
				const code = settledExitCode(aborted, role.artifact, role.detailsRequired);
				if (code === undefined) return;
				finish(code);
				if (role.done) void runTmux(["kill-session", "-t", sessionFromDone(role.done) ?? ""]);
			},
		);
	}

	onEvent(
		pi,
		"session_shutdown",
		{
			where: "session/completion.ts:user quit",
			note: "A normal quit records the manual-exit code, but reload and session switches do not",
		},
		(event: unknown) => {
			const reason = (event as { reason?: string } | undefined)?.reason;
			if (!shouldRecordUserExit(reason, role.exitFile)) return;
			finish(USER_EXIT_CODE);
		},
	);
}
