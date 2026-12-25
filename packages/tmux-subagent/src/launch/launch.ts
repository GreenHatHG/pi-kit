import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	buildPaneCommand,
	type CompletionProfile,
	isWatchdogAvailable,
	registerPaneDiedHook,
	resolveCompletion,
	WATCHDOG_TOOL,
} from "../completion/profile";
import type { DeliverableWriteOptions } from "../core/config";
import { paneFlags } from "../core/pane";
import { kebab, resolvePaths, type SubagentPaths, shortId } from "../core/paths";
import { runTmux, SOCKET, styleSubagentSession } from "../core/tmux";
import { type SubagentMode, taskMode } from "../modes/types";

async function existingSessionReport(session: string): Promise<string | undefined> {
	const has = await runTmux(["has-session", "-t", session]);
	if (has.code !== 0) return undefined;
	const ls = await runTmux(["ls"]);
	return `Session ${session} already exists, not starting another one.\nSessions on the ${SOCKET} socket:\n${ls.stdout || ls.stderr}`;
}

/** A leftover exit file from a same-named earlier run would poison this run's success check. */
function prepareRunDir(paths: SubagentPaths, brief: string): void {
	mkdirSync(paths.dir, { recursive: true });
	writeFileSync(paths.briefPath, brief, { mode: 0o600 });
	try {
		rmSync(paths.exitFile, { force: true });
	} catch {
		/* ignore */
	}
}

/**
 * Wait length suggested to the main-session model. A blocking wait costs zero tokens, so the timeout
 * only buys recovery from a signal that never comes — and every timeout costs a full tool round trip.
 * Measured over 109 completed runs: median 243s, p90 688s, max 3186s (37% pass 300s, 15% pass 600s).
 * 1800s covers ~97% and stays far below pi's bash cap of ~2147483s.
 */
const SUGGESTED_WAIT_TIMEOUT_SECONDS = 1800;

/**
 * tmux wait-for -S is remembered by the server, so resending a timed-out wait-for returns at once and
 * there is no lost-signal race. The wait still has to be bounded: the signal may never come at all
 * (the model skipped watchdog_decide, the nudge budget ran out, or the watchdog never started).
 */
function buildMainAgentNote(paths: SubagentPaths, exitNote: string): string {
	return `To get the result, run in bash: tmux -L ${SOCKET} wait-for ${paths.done}. Waiting must be bounded: use the bash tool's own timeout argument (${SUGGESTED_WAIT_TIMEOUT_SECONDS}s is a good pick; it is a tool-call argument, do not add a shell timeout prefix inside the command). Blocking waits cost zero tokens. On timeout just resend this command to keep waiting (tmux remembers sent signals, so it won't block forever). If it times out 2-3 times in a row and \`TMUX= tmux -L ${SOCKET} has-session -t ${paths.session}\` still shows the session: run \`tmux -L ${SOCKET} capture-pane -t ${paths.session} -p | tail -30\` to see what's up — the sub-agent may have skipped a ${WATCHDOG_TOOL} call or be stuck, so keep waiting or kill-session and treat it as failed. After it returns, read ${paths.artifactPath}. If exit is non-zero or the reply is empty, read ${paths.logPath} for the sub-agent's stderr to find the root cause. If the exit file is missing or exit=0 but the deliverable is empty/missing (a silent kill or crash), read ${paths.dir}/signals.log (the sub-agent's flight recorder: external signals, crashes and exit events) to find why it died. ${exitNote}`;
}

interface LaunchResult {
	ok: boolean;
	/** into the LLM context; keep it short */
	text: string;
	/** operator cheatsheet: TUI only */
	ops?: string;
	/** brief text: TUI only */
	brief?: string;
	session?: string;
	artifactPath?: string;
	detailsPath?: string;
	exitFile?: string;
	done?: string;
	logPath?: string;
}

function opsCheatsheet(
	session: string,
	artifactPath: string,
	exitFile: string,
	done: string,
	signalsLog: string,
): string {
	return `# Watch the sub-agent live (recommended: /attach in the main session opens a popup — press prefix key d to leave; it only detaches and does not affect the sub-agent. The session closes itself when the task is done; read the pi session history jsonl to review the run)
# Note: attaching nested inside your own tmux eats the prefix key first — Ctrl-b d detaches the whole tmux; to leave the inner one press the prefix twice (Ctrl-b Ctrl-b d), or just use /attach
tmux -L pi-sub attach -t ${session}

# Check current progress without entering (grabs the last screen)
tmux -L pi-sub capture-pane -t ${session} -p | tail -30

# List all running sub-agents
tmux -L pi-sub ls

# Read the deliverable (after it is written)
cat ${artifactPath}

# Block until it finishes (the sub-agent sends a signal when done, or when the process exits, either way; the command returns right after)
# Run it with the tool's timeout (e.g. ${SUGGESTED_WAIT_TIMEOUT_SECONDS}s): tmux remembers sent signals, so on timeout
# just resend this command (it won't block forever); if it times out several times and
# tmux -L pi-sub has-session -t <session> still shows the session, use capture-pane above
# to see what's up — the sub-agent may have skipped a ${WATCHDOG_TOOL} call or be stuck; keep waiting
# or kill-session and treat it as failed
tmux -L pi-sub wait-for ${done}

# Exit code (0 = clean wrap-up; non-zero = failure; missing file = killed/crash)
cat ${exitFile}

# Why it died without a report: signals, crashes and exit events (flight recorder)
cat ${signalsLog}

# Kill just this sub-agent
tmux -L pi-sub kill-session -t ${session}

# Final cleanup after everything (clears all leftovers on the dedicated socket, not your own tmux)
tmux -L pi-sub kill-server`;
}

function startedResult(
	paths: SubagentPaths,
	completion: CompletionProfile,
	brief: string,
	requiresDetails: boolean,
	note = "",
): LaunchResult {
	return {
		ok: true,
		text: `Sub-agent started (deliverable: ${paths.artifactPath}).${note} ${buildMainAgentNote(paths, completion.exitNote)}`,
		ops: opsCheatsheet(paths.session, paths.artifactPath, paths.exitFile, paths.done, `${paths.dir}/signals.log`),
		session: paths.session,
		artifactPath: paths.artifactPath,
		exitFile: paths.exitFile,
		...(requiresDetails ? { detailsPath: paths.detailsPath } : {}),
		done: paths.done,
		logPath: paths.logPath,
		brief,
	};
}

export async function launchSub(
	pi: ExtensionAPI,
	question: string,
	context: string | undefined,
	mode: SubagentMode = taskMode,
	extraArgs: string[] = [],
	opts?: {
		parentSessionId?: string | undefined;
		/** verbatim user text; only the verification brief uses it */
		userWords?: string | undefined;
		writeOptions?: DeliverableWriteOptions | undefined;
	},
): Promise<LaunchResult> {
	if (!question.trim()) {
		return { ok: false, text: "Missing task description (question)." };
	}

	const useWatchdog = isWatchdogAvailable(pi);
	const parentSessionId = opts?.parentSessionId;
	if (!parentSessionId) {
		return { ok: false, text: "Could not figure out the current main session; sub-agent not started." };
	}
	const paths = resolvePaths(`${kebab(question)}-${shortId()}`);
	const completion = resolveCompletion(useWatchdog, paths, mode.requiresDetails === true);

	const clash = await existingSessionReport(paths.session);
	if (clash) {
		return { ok: false, text: clash };
	}

	const brief = mode.brief(question, context, paths.artifactPath, useWatchdog, opts?.userWords, opts?.writeOptions);
	prepareRunDir(paths, brief);

	// pi's single-value flags (--model/--tools/--system-prompt) are last-wins, so the caller's
	// extraArgs must come after the mode preset to override it
	const flags: string[] = [
		...paneFlags(paths, {
			watchdog: useWatchdog,
			...(mode.requiresDetails ? { detailsRequired: true } : {}),
			...(opts?.writeOptions ? { writeOptions: opts.writeOptions } : {}),
		}),
		...completion.watchdogArgs,
		...mode.presetFlags(useWatchdog),
		...extraArgs,
	];

	// No tmux -e at all: everything the pane needs is in its own command line, so a process the pane
	// starts cannot inherit the wrap-up contract and fire it against the parent run.
	const launch = await runTmux([
		"new-session",
		"-d",
		"-s",
		paths.session,
		"-x",
		"220",
		"-y",
		"50",
		buildPaneCommand(completion, flags, paths),
	]);
	if (launch.code !== 0) {
		return { ok: false, text: `tmux launch failed: ${launch.stderr || launch.stdout}` };
	}

	// The owner + mode session options are what /attach and the agent list filter on. A chained tmux
	// call must open with a complete command (a bare "set-option -t <session> ;" is an error). Losing
	// these is not fatal, but the run then only shows up through capture-pane, so say that in the note.
	const opt = await runTmux([
		"set-option",
		"-t",
		paths.session,
		"@pi-sub-parent-session",
		parentSessionId,
		";",
		"set-option",
		"-t",
		paths.session,
		"@pi-sub-mode",
		mode.name,
	]);
	const labelNote =
		opt.code === 0
			? ""
			: ` WARNING: the tmux session labels could not be written (${(opt.stderr || opt.stdout).trim()}), so /attach and the agent list will not show this run; check it with tmux -L ${SOCKET} capture-pane -t ${paths.session} -p | tail -30 instead.`;

	await styleSubagentSession(paths.session);

	const hookError = await registerPaneDiedHook(paths);
	if (hookError) {
		if (completion.rollbackOnHookFailure) {
			// the batch path's only signal source is this hook
			await runTmux(["kill-session", "-t", paths.session]);
			return {
				ok: false,
				text: `Failed to register the pane-died hook (${hookError}); session reclaimed. The done signal can't be guaranteed, so the sub-agent was not started.`,
			};
		}
		// watchdog path keeps running: ON_STOP still signals, only the crash backstop is gone
		return {
			ok: true,
			text: `Sub-agent started, but the pane-died hook failed to register (${hookError}): a crash no longer sends the done signal automatically, so watch it by hand or check on timeout. Deliverable: ${paths.artifactPath}`,
			session: paths.session,
			artifactPath: paths.artifactPath,
			exitFile: paths.exitFile,
			...(mode.requiresDetails ? { detailsPath: paths.detailsPath } : {}),
			done: paths.done,
			logPath: paths.logPath,
		};
	}

	return startedResult(paths, completion, brief, mode.requiresDetails === true, labelNote);
}
