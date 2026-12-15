/** Two wrap-up protocols: interactive pi driven by the watchdog, and the `pi -p` batch fallback. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentPaths } from "../core/paths";
import { runTmux, SOCKET, shQuote } from "../core/tmux";

/**
 * pi-watchdog owns these flag names. Copied, not imported: the two packages install and version
 * separately, so a rename on either side has to be mirrored here. The config value uses the same tokens
 * as /watchdog.
 */
const WATCHDOG_CONFIG_FLAG = "pi-kit-watchdog-config";
const WATCHDOG_ONSTOP_FLAG = "pi-kit-watchdog-on-stop";
const WATCHDOG_PIDFILE_FLAG = "pi-kit-watchdog-pidfile";

/** pi-watchdog owns this name (its src/constants.ts TOOL_NAME). Copied, not imported: separate installs, so a rename upstream must be mirrored here. */
export const WATCHDOG_TOOL = "watchdog_decide";

/**
 * Probe at spawn time, never at load time: extension registration order is not guaranteed. The
 * source check keeps a same-named skill or prompt template from passing as the extension.
 */
export function isWatchdogAvailable(pi: ExtensionAPI): boolean {
	return pi.getCommands().some((c) => c.name === "watchdog" && c.source === "extension");
}

export interface CompletionProfile {
	kind: "watchdog" | "batch";
	piCommandPrefix: "pi" | "pi -p";
	outputRedirect: string;
	/** Watchdog-only pi CLI flags (the wrap-up contract); empty on the batch path. */
	watchdogArgs: string[];
	/** The batch path's only done-signal source is the pane-died hook, so losing it must roll the run back. */
	rollbackOnHookFailure: boolean;
	exitNote: string;
}

export function resolveCompletion(useWatchdog: boolean, paths: SubagentPaths): CompletionProfile {
	if (useWatchdog) {
		return {
			kind: "watchdog",
			piCommandPrefix: "pi",
			// stderr only: an extension that fails to load writes stderr and exits at once, which otherwise
			// reads as exit=1 with an empty reply and no cause. stdout stays in the pane for watchers.
			outputRedirect: ` 2> ${paths.logPath}`,
			watchdogArgs: [
				`--${WATCHDOG_CONFIG_FLAG}`,
				// shQuote is not optional: these values are inlined into the pane command line, and the chain
				// is full of ; > $ — unquoted it splits into separate commands and the pane dies instantly.
				shQuote("timeout=5 max=50 mode=keep"),
				`--${WATCHDOG_PIDFILE_FLAG}`,
				shQuote(`${paths.dir}/pi.pid`),
				`--${WATCHDOG_ONSTOP_FLAG}`,
				// Order matters. Write the exit file BEFORE the signal: pi is still alive when the waiter
				// wakes, so a missing file would read as a crash instead of a result. kill-session then
				// SIGHUPs the pane shell, which normally dies before its own `echo $?` can overwrite it.
				// 98 = wrapped up with no deliverable (a "done" call that wrote no report was a fake success).
				// Auth: only the pane pi may fire this chain. pi-watchdog writes its pid to the pidfile when
				// ON_STOP runs, and $PPID of this chain is the pane pi; a descendant that inherited the old env
				// (a vitest worker, a stray script) must not kill-session the pane. A gated exit still writes the
				// exit file and releases the waiter, because a stale pidfile used to hang it until the pane-died
				// backstop. Both branches stamp the flight recorder so a swallowed wrap-up is diagnosable.
				shQuote(
					`if [ -s ${paths.dir}/pi.pid ] && [ "$(cat ${paths.dir}/pi.pid)" != "$PPID" ]; then echo 98 > ${paths.exitFile}; echo "$(date -u +%FT%TZ) ON_STOP gated (pidfile=$(cat ${paths.dir}/pi.pid 2>/dev/null) ppid=$PPID)" >> ${paths.dir}/signals.log 2>/dev/null; TMUX= tmux -L ${SOCKET} wait-for -S ${paths.done}; exit 0; fi; echo "$(date -u +%FT%TZ) ON_STOP fired (pi pid=$PPID)" >> ${paths.dir}/signals.log 2>/dev/null; if [ -s ${paths.artifactPath} ]; then echo 0; else echo 98; fi > ${paths.exitFile} && TMUX= tmux -L ${SOCKET} wait-for -S ${paths.done} && sleep 0.3 && TMUX= tmux -L ${SOCKET} kill-session -t ${paths.session}`,
				),
			],
			rollbackOnHookFailure: false,
			exitNote:
				"exit file 0 = clean wrap-up with a non-empty deliverable; 98 = wrapped up without a deliverable (model called done but wrote no report); other non-zero or missing = failure/abnormal exit.",
		};
	}
	return {
		kind: "batch",
		piCommandPrefix: "pi -p",
		outputRedirect: ` > ${paths.logPath} 2>&1`,
		watchdogArgs: [],
		rollbackOnHookFailure: true,
		exitNote: "Sub-agent runs in pi -p batch mode: exit file 0 = success, non-zero = failure, missing = crash/killed.",
	};
}

/**
 * The brief goes in as a positional argument: in -p mode that makes pi wait for the turn, while a
 * sendUserMessage from a command handler is fire-and-forget and -p would exit before it started.
 */
export function buildPaneCommand(completion: CompletionProfile, flags: string[], paths: SubagentPaths): string {
	const briefTask = shQuote(`Read the brief at ${paths.briefPath} and execute it fully.`);
	const piCommand = `${completion.piCommandPrefix} ${flags.join(" ")} ${briefTask}${completion.outputRedirect}`;
	return `${piCommand}; echo $? > ${paths.exitFile}`;
}

/**
 * Crash backstop: the signal fires when the pane dies for any reason, with no help from the
 * sub-agent's LLM. Returns the failure reason (trimmed), or undefined on success.
 */
export async function registerPaneDiedHook(paths: SubagentPaths): Promise<string | undefined> {
	// the channel name is letters/digits/dashes only, so single-quoting it in the hook is safe
	const hook = await runTmux([
		"set-hook",
		"-t",
		paths.session,
		"pane-died",
		`run-shell -b 'TMUX= tmux -L ${SOCKET} wait-for -S ${paths.done}'`,
	]);
	if (hook.code === 0) return undefined;
	return (hook.stderr || hook.stdout).trim();
}
