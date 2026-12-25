import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentPaths } from "../core/paths";
import { runTmux, SOCKET, shQuote } from "../core/tmux";

const WATCHDOG_CONFIG_FLAG = "pi-kit-watchdog-config";
const WATCHDOG_ONSTOP_FLAG = "pi-kit-watchdog-on-stop";
const WATCHDOG_PIDFILE_FLAG = "pi-kit-watchdog-pidfile";

export const WATCHDOG_TOOL = "watchdog_decide";

export function isWatchdogAvailable(pi: ExtensionAPI): boolean {
	return pi.getCommands().some((c) => c.name === "watchdog" && c.source === "extension");
}

export interface CompletionProfile {
	kind: "watchdog" | "interactive";
	piCommandPrefix: "pi";
	outputRedirect: string;
	watchdogArgs: string[];
	rollbackOnHookFailure: boolean;
	requiresDetails: boolean;
	exitNote: string;
}

export function resolveCompletion(
	useWatchdog: boolean,
	paths: SubagentPaths,
	detailsRequired = false,
): CompletionProfile {
	if (useWatchdog) {
		return {
			kind: "watchdog",
			piCommandPrefix: "pi",
			outputRedirect: ` 2> ${paths.logPath}`,
			watchdogArgs: [
				`--${WATCHDOG_CONFIG_FLAG}`,
				shQuote("timeout=5 max=50 mode=keep"),
				`--${WATCHDOG_PIDFILE_FLAG}`,
				shQuote(`${paths.dir}/pi.pid`),
				`--${WATCHDOG_ONSTOP_FLAG}`,
				shQuote(
					`if [ -s ${paths.dir}/pi.pid ] && [ "$(cat ${paths.dir}/pi.pid)" != "$PPID" ]; then if [ "$(cat ${paths.exitFile} 2>/dev/null)" != "96" ]; then echo 98 > ${paths.exitFile}; fi; echo "$(date -u +%FT%TZ) ON_STOP gated (pidfile=$(cat ${paths.dir}/pi.pid 2>/dev/null) ppid=$PPID)" >> ${paths.dir}/signals.log 2>/dev/null; TMUX= tmux -L ${SOCKET} wait-for -S ${paths.done}; exit 0; fi; echo "$(date -u +%FT%TZ) ON_STOP fired (pi pid=$PPID)" >> ${paths.dir}/signals.log 2>/dev/null; if [ "$(cat ${paths.exitFile} 2>/dev/null)" != "96" ]; then if [ -s ${paths.artifactPath} ] && ${detailsRequired ? `[ -s ${paths.detailsPath} ]` : `true`}; then echo 0; else echo 98; fi > ${paths.exitFile}; fi && TMUX= tmux -L ${SOCKET} wait-for -S ${paths.done} && sleep 0.3 && TMUX= tmux -L ${SOCKET} kill-session -t ${paths.session}`,
				),
			],
			rollbackOnHookFailure: false,
			requiresDetails: detailsRequired,
			exitNote:
				"exit file 0 = clean wrap-up with a non-empty deliverable; 98 = wrapped up without a deliverable; 96 = user quit; other non-zero or missing = failure/abnormal exit.",
		};
	}
	return {
		kind: "interactive",
		piCommandPrefix: "pi",
		outputRedirect: "",
		watchdogArgs: [],
		rollbackOnHookFailure: true,
		requiresDetails: false,
		exitNote:
			"No-watchdog sub-agent: 0 = settled with a non-empty deliverable; 98 = settled without one; 96 = user quit; missing/other = failure or abnormal exit.",
	};
}

export function buildPaneCommand(completion: CompletionProfile, flags: string[], paths: SubagentPaths): string {
	const briefTask = shQuote(`Read the brief at ${paths.briefPath} and execute it fully.`);
	const piCommand = `${completion.piCommandPrefix} ${flags.join(" ")} ${briefTask}${completion.outputRedirect}`;
	const completionCheck = completion.requiresDetails
		? `if [ "$pi_status" -eq 0 ] && [ -s ${paths.artifactPath} ] && [ -s ${paths.detailsPath} ]; then echo 0; else echo 98; fi`
		: `echo "$pi_status"`;
	return `${piCommand}; pi_status=$?; if [ ! -e ${paths.exitFile} ]; then ${completionCheck} > ${paths.exitFile}; fi`;
}

export async function registerPaneDiedHook(paths: SubagentPaths): Promise<string | undefined> {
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
