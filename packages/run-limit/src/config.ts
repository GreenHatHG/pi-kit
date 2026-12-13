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

const DEFAULT_CONFIG: RunLimitConfig = {
	maxrunMinutes: DEFAULT_MAXRUN_MINUTES,
	maxrep: DEFAULT_MAXREP,
	maxcall: DEFAULT_MAXCALL,
};

type ParsedConfig = { ok: true; config: RunLimitConfig } | { ok: false; error: string };

const KNOWN_KEYS = "maxrun/maxrep/maxcall/message";

export function parseRunLimitConfig(raw: string): ParsedConfig {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { ok: true, config: { ...DEFAULT_CONFIG } };
	const config: RunLimitConfig = { ...DEFAULT_CONFIG };
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === undefined) break;
		const eq = token.indexOf("=");
		if (eq <= 0) return { ok: false, error: `Unknown arg "${token}" (only key=value, supports ${KNOWN_KEYS})` };
		const key = token.slice(0, eq);
		const value = token.slice(eq + 1);
		if (key === "maxrun") {
			if (!/^\d+$/.test(value))
				return {
					ok: false,
					error: `maxrun value "${value}" is not a whole number of minutes, e.g. maxrun=30 (0 disables)`,
				};
			config.maxrunMinutes = parseInt(value, 10);
		} else if (key === "maxrep") {
			if (!/^\d+$/.test(value))
				return {
					ok: false,
					error: `maxrep value "${value}" is not a whole number, e.g. maxrep=6 (0 disables)`,
				};
			config.maxrep = parseInt(value, 10);
		} else if (key === "maxcall") {
			if (!/^\d+$/.test(value))
				return {
					ok: false,
					error: `maxcall value "${value}" is not a whole number, e.g. maxcall=4 (0 disables)`,
				};
			config.maxcall = parseInt(value, 10);
		} else if (key === "message") {
			const joined = [value, ...tokens.slice(i + 1)].filter(Boolean).join(" ").trim();
			config.message = joined || undefined;
			break;
		} else {
			return { ok: false, error: `Unknown arg "${key}" (only ${KNOWN_KEYS})` };
		}
	}
	return { ok: true, config };
}

export function loadEnvConfig(env: NodeJS.ProcessEnv = process.env): { config?: RunLimitConfig; error?: string } {
	const raw = env.PI_RUN_LIMIT;
	if (raw === undefined || raw.trim() === "") return { config: { ...DEFAULT_CONFIG } };
	const lowered = raw.trim().toLowerCase();
	if (lowered === "0" || lowered === "false") return { config: { maxrunMinutes: 0, maxrep: 0, maxcall: 0 } };
	if (lowered === "1" || lowered === "true") return { config: { ...DEFAULT_CONFIG } };
	const parsed = parseRunLimitConfig(raw);
	if (!parsed.ok) return { error: parsed.error };
	return { config: parsed.config };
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
