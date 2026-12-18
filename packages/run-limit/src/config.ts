import { kitInt, kitString, piKitSection } from "pi-kit-config";

export const DEFAULT_MAXRUN_MINUTES = 30;

// Corpus: healthy thinking repeats p99 = 3; true loops started at 6.
export const DEFAULT_MAXREP = 6;

// Corpus: identical results >=4 and identical errors >=3 were true loops; do not lower these defaults.
export const DEFAULT_MAXCALL = 4;

// Watchdog control calls repeat by design and must never trip the tool-loop breaker.
export const CONTROL_TOOLS = new Set(["stop_watchdog", "watchdog_decide"]);

export interface RunLimitConfig {
	maxrunMinutes: number;
	maxrep: number;
	maxcall: number;
	message?: string | undefined;
}

/**
 * Durable config from the shared pi-kit settings section (settings.json `piKit.runlimit`),
 * read at session_start. Replaces the PI_RUN_LIMIT env string; per-field coercion falls back
 * to defaults, so a broken key can only weaken a limit back to its default, never disable the guard.
 */
export function readKitConfig(pi: { getSettings(): unknown }): RunLimitConfig {
	const section = piKitSection(pi, "runlimit");
	const config: RunLimitConfig = {
		maxrunMinutes: kitInt(section, "maxrunMinutes", DEFAULT_MAXRUN_MINUTES),
		maxrep: kitInt(section, "maxrep", DEFAULT_MAXREP),
		maxcall: kitInt(section, "maxcall", DEFAULT_MAXCALL),
	};
	const message = kitString(section, "message", "");
	if (message) config.message = message;
	return config;
}

export function toolLoopText(toolName: string, runLen: number, extra?: string): string {
	const line =
		`[Automated tool-call-loop breaker — not user input] You have made ${runLen} consecutive identical "${toolName}" calls with identical output. ` +
		"The result will not change on a retry. Do not call it again. " +
		"Change the approach: fix the arguments (e.g. a missing url/query/offset), use a different tool or source, or wrap up and deliver what you have. " +
		"If the information is unavailable, say so and finish the task with what you already collected.";
	return extra ? `${line}\n\nTask instruction: ${extra}` : line;
}

export function loopText(repeats: number, extra?: string): string {
	const line =
		`[Automated thinking-loop breaker — not user input] Your response repeated the same sentences ${repeats} times (stuck thinking loop) and was aborted. ` +
		"Re-examine before continuing: state your current root-cause hypothesis (file:line) and the single cheapest test that would confirm or refute it. " +
		"If the task is essentially done, wrap up and deliver now. Do not restate reasoning you have already written — every sentence must add something new.";
	return extra ? `${line}\n\nTask instruction: ${extra}` : line;
}

export function overrunText(elapsedMinutes: number, limitMinutes: number, extra?: string): string {
	const line =
		`[Automated run-overrun — not user input] This exchange has run for ${elapsedMinutes} minutes (limit ${limitMinutes}). ` +
		"Stop and re-examine before continuing: state your current root-cause hypothesis (file:line) and the single cheapest test that would confirm or refute it. " +
		"If the hypothesis is already confirmed or the task is essentially done, wrap up and deliver now — do not keep verifying by other means. " +
		"Do not start a new line of investigation without stating why the current one is dead.";
	return extra ? `${line}\n\nTask instruction: ${extra}` : line;
}
