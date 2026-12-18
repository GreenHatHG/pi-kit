import { kitBool, kitInt, piKitSection } from "pi-kit-config";

/**
 * Limit config: defaults, piKit settings seeds, and `/bash-guard` argument parsing.
 *
 * Config is saved into the session with `pi.appendEntry(CONFIG_CUSTOM_TYPE, cfg)` and replayed from
 * the active branch on resume; env vars only seed it when the session has no saved config yet.
 */

/** Session entry customType used to save config. */
export const CONFIG_CUSTOM_TYPE = "bash-guard-config";

export interface GuardConfig {
	/** Master switch. When off, no opening hint and no output interception. */
	enabled: boolean;
	/** Opening discipline hint. When off, no `[BASH OUTPUT DISCIPLINE]` injection (fence notices are unaffected). */
	hint: boolean;
	/** Pre-scan block: find/grep/rg rooted at `$HOME`, `/`, or a system dir (`/etc`, etc.) is blocked outright. */
	scanBlock: boolean;
	/** Byte limit for process output (search/list/dump). 0 = no limit for this tier. */
	maxBytes: number;
	/**
	 * Byte limit for valuable-payload commands (not search/list). 0 = no limit for this tier.
	 * Search/list uses `maxBytes`; everything else gets this wider value, so content the model needs
	 * isn't pushed into "save to disk + read in slices".
	 */
	payloadMaxBytes: number;
	/** Preview lines kept from the head. */
	previewHead: number;
	/** Preview lines kept from the tail. */
	previewTail: number;
	/** Tail preview lines when the command fails (non-zero exit) — errors are usually at the end, so show more. */
	errorPreviewTail: number;
	/** Validate tool-call arguments (paths, numbers, string length) at the tool_call boundary. */
	argGuard: boolean;
	/** Block bash when the same command shape has run with no assistant text in between. */
	streakBlock: boolean;
}

export const DEFAULT_CONFIG: GuardConfig = {
	enabled: true,
	hint: true,
	scanBlock: true,
	maxBytes: 8 * 1024,
	payloadMaxBytes: 30 * 1024,
	previewHead: 20,
	previewTail: 15,
	errorPreviewTail: 25,
	argGuard: true,
	streakBlock: true,
};

/**
 * Durable config from the shared pi-kit settings section (settings.json `piKit.bashguard`),
 * read at factory/session_start. Replaces the PI_BASH_GUARD_* env vars; per-field coercion
 * falls back to defaults, so a broken key can only weaken a knob back to its default.
 */
export function readKitConfig(pi: { getSettings(): unknown }): GuardConfig {
	const section = piKitSection(pi, "bashguard");
	const cfg: GuardConfig = { ...DEFAULT_CONFIG };
	cfg.enabled = kitBool(section, "enabled", cfg.enabled);
	cfg.scanBlock = kitBool(section, "scanBlock", cfg.scanBlock);
	cfg.hint = kitBool(section, "hint", cfg.hint);
	cfg.argGuard = kitBool(section, "argGuard", cfg.argGuard);
	cfg.streakBlock = kitBool(section, "streakBlock", cfg.streakBlock);
	cfg.maxBytes = kitInt(section, "maxBytes", cfg.maxBytes);
	cfg.payloadMaxBytes = kitInt(section, "payloadMaxBytes", cfg.payloadMaxBytes);
	cfg.previewHead = kitInt(section, "previewHead", cfg.previewHead, 1);
	cfg.previewTail = kitInt(section, "previewTail", cfg.previewTail, 1);
	cfg.errorPreviewTail = kitInt(section, "errorPreviewTail", cfg.errorPreviewTail, 1);
	return cfg;
}

/** Result of parsing `/bash-guard` arguments. */
type CommandParseResult =
	| { kind: "config"; config: GuardConfig }
	| { kind: "status" }
	| { kind: "audit"; scope: "project" | "all" }
	| { kind: "error"; message: string };

/**
 * Parse `/bash-guard` args: empty toggles on/off; `on`/`off`; `status`; `scan <on|off>`;
 * `hint <on|off>`; `bytes <n>`; `payload <n>`; `preview <head> [tail]` (n = 0 means no limit);
 * `audit [project]` builds the history-audit prompt (default = every session on the machine;
 * `project` narrows it to this project's sessions).
 */
export function parseCommandArgs(args: string, current: GuardConfig): CommandParseResult {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) {
		return { kind: "config", config: { ...current, enabled: !current.enabled } };
	}

	const [cmd = "", ...rest] = tokens;
	switch (cmd.toLowerCase()) {
		case "on":
		case "enable":
			return { kind: "config", config: { ...current, enabled: true } };
		case "off":
		case "disable":
			return { kind: "config", config: { ...current, enabled: false } };
		case "status":
			return { kind: "status" };
		case "scan": {
			const value = rest[0]?.toLowerCase();
			if (value === "on" || value === "off") {
				return { kind: "config", config: { ...current, scanBlock: value === "on" } };
			}
			return { kind: "error", message: `scan expects on|off, got: ${rest[0] ?? "(nothing)"}` };
		}
		case "hint": {
			const value = rest[0]?.toLowerCase();
			if (value === "on" || value === "off") {
				return { kind: "config", config: { ...current, hint: value === "on" } };
			}
			return { kind: "error", message: `hint expects on|off, got: ${rest[0] ?? "(nothing)"}` };
		}
		case "arg": {
			const value = rest[0]?.toLowerCase();
			if (value === "on" || value === "off") {
				return { kind: "config", config: { ...current, argGuard: value === "on" } };
			}
			return { kind: "error", message: `arg expects on|off, got: ${rest[0] ?? "(nothing)"}` };
		}
		case "streak": {
			const value = rest[0]?.toLowerCase();
			if (value === "on" || value === "off") {
				return { kind: "config", config: { ...current, streakBlock: value === "on" } };
			}
			return { kind: "error", message: `streak expects on|off, got: ${rest[0] ?? "(nothing)"}` };
		}
		case "bytes": {
			const n = Number.parseInt(rest[0] ?? "", 10);
			if (!Number.isFinite(n) || n < 0) {
				return {
					kind: "error",
					message: `bytes expects a non-negative integer (0 = unlimited), got: ${rest[0] ?? "(nothing)"}`,
				};
			}
			return { kind: "config", config: { ...current, maxBytes: n } };
		}
		case "payload": {
			const n = Number.parseInt(rest[0] ?? "", 10);
			if (!Number.isFinite(n) || n < 0) {
				return {
					kind: "error",
					message: `payload expects a non-negative integer (0 = unlimited), got: ${rest[0] ?? "(nothing)"}`,
				};
			}
			return { kind: "config", config: { ...current, payloadMaxBytes: n } };
		}
		case "preview": {
			const head = Number.parseInt(rest[0] ?? "", 10);
			if (!Number.isFinite(head) || head < 0) {
				return { kind: "error", message: `preview expects <head> [tail], got: ${rest[0] ?? "(nothing)"}` };
			}
			const tail = rest[1] === undefined ? current.previewTail : Number.parseInt(rest[1], 10);
			if (!Number.isFinite(tail) || tail < 0) {
				return { kind: "error", message: `preview tail must be a non-negative integer, got: ${rest[1]}` };
			}
			return { kind: "config", config: { ...current, previewHead: head, previewTail: tail } };
		}
		case "audit": {
			// Default is the whole agent history: a guard tuned on one project misses how it behaves elsewhere.
			const arg = rest[0]?.toLowerCase();
			if (arg !== undefined && arg !== "all" && arg !== "project") {
				return {
					kind: "error",
					message: `audit expects no arguments besides optional "project", got: ${rest[0]}`,
				};
			}
			if (rest[1] !== undefined) {
				return { kind: "error", message: `audit expects no arguments besides optional "project", got: ${rest[1]}` };
			}
			return { kind: "audit", scope: arg === "project" ? "project" : "all" };
		}
		default:
			return {
				kind: "error",
				message: `Unknown /bash-guard argument: ${cmd}. Use: on | off | status | scan <on|off> | hint <on|off> | arg <on|off> | bytes <n> | payload <n> | preview <head> [tail] | audit [all]`,
			};
	}
}

/** Replay the last saved config from session branch entries, or undefined if there is none. */
export function readPersistedConfig(
	branch: Array<{ type?: string; customType?: string; data?: unknown }>,
): GuardConfig | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type === "custom" && entry.customType === CONFIG_CUSTOM_TYPE) {
			const data = entry.data as Partial<GuardConfig> | undefined;
			if (!data || typeof data !== "object" || Array.isArray(data)) continue;
			return { ...DEFAULT_CONFIG, ...data };
		}
	}
	return undefined;
}
