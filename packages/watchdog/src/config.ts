import type { PiKitConfig, WatchdogOnErrorPolicy } from "pi-kit-contracts";
import { DEFAULT_TIMEOUT_SECONDS } from "./constants.ts";
import { paneConfig } from "./pane.ts";

export interface KitWatchdogConfig {
	onError: WatchdogOnErrorPolicy;
	/** Present when piKit.watchdog.onError was set to something unusable; the default applied anyway. */
	invalidOnError?: string | undefined;
}

/**
 * The pi-kit shared settings section (settings.json `piKit.watchdog`). Runtime channels
 * (/watchdog command, env, flag) stay untouched: this only carries cross-plugin composition
 * policy that has no command token. Missing section or missing value → "nudge".
 */
export function readKitWatchdogConfig(pi: { getSettings(): unknown }): KitWatchdogConfig {
	let raw: unknown;
	try {
		raw = (pi.getSettings() as { piKit?: PiKitConfig } | undefined)?.piKit?.watchdog?.onError;
	} catch {
		return { onError: "nudge" };
	}
	if (raw === undefined) return { onError: "nudge" };
	if (raw === "nudge" || raw === "stop") return { onError: raw };
	return { onError: "nudge", invalidOnError: String(raw) };
}

// timeout=seconds  nudge after N idle seconds
// max=N            nudge at most N times
// message=text     extra order, glued after the fixed trigger line (never replaces it)
// mode=once|keep   keep means watchdog_decide only pauses, and the next user message resumes
type ParsedConfig =
	| {
			ok: true;
			timeoutSeconds: number;
			maxNudges?: number | undefined;
			message?: string | undefined;
			keepAlive: boolean;
	  }
	| { ok: false; error: string };

const KNOWN_KEYS = "timeout/max/message/mode";

export function parseConfig(raw: string): ParsedConfig {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { ok: true, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS, keepAlive: false };
	let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
	let maxNudges: number | undefined;
	let keepAlive = false;
	let message: string | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === undefined) break;
		const eq = token.indexOf("=");
		if (eq <= 0) return { ok: false, error: `Unknown arg "${token}" (only key=value, supports ${KNOWN_KEYS})` };
		const key = token.slice(0, eq);
		const value = token.slice(eq + 1);
		if (key === "timeout") {
			if (!/^\d+$/.test(value))
				return { ok: false, error: `timeout value "${value}" is not a positive whole number, e.g. timeout=30` };
			timeoutSeconds = Math.max(1, parseInt(value, 10));
		} else if (key === "max") {
			if (!/^\d+$/.test(value))
				return { ok: false, error: `max value "${value}" is not a positive whole number, e.g. max=5` };
			maxNudges = Math.max(1, parseInt(value, 10));
		} else if (key === "mode") {
			if (value !== "once" && value !== "keep")
				return { ok: false, error: `mode value "${value}" must be once or keep` };
			keepAlive = value === "keep";
		} else if (key === "message") {
			const joined = [value, ...tokens.slice(i + 1)].filter(Boolean).join(" ").trim();
			message = joined || undefined;
			break;
		} else {
			return { ok: false, error: `Unknown arg "${key}" (only ${KNOWN_KEYS})` };
		}
	}
	return { ok: true, timeoutSeconds, maxNudges, message, keepAlive };
}

// PI_WATCHDOG=1 auto-starts with defaults; PI_WATCHDOG=0/false stays off;
// PI_WATCHDOG="timeout=30 max=100" passes the same tokens as /watchdog.
// A launcher hands the same string to --pi-kit-watchdog-config instead, which does not leak to
// processes the session itself starts; the flag wins when both are present.
export function parseEnvConfig(): ParsedConfig | null {
	const raw = paneConfig();
	if (!raw || raw === "0" || raw === "false") return null;
	if (raw === "1" || raw === "true") return parseConfig("");
	return parseConfig(raw);
}
