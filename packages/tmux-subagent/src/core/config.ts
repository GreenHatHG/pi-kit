import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type KitSection, piKitSection } from "pi-kit-config";

/** The ":" suffixes pi --model accepts; a level pi does not know stays part of the model id. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevelName = (typeof THINKING_LEVELS)[number];

interface AdvisorFileConfig {
	enabled?: boolean;
	/** pi --model string: "provider/id" or "provider/id:high". */
	model?: string;
	/** Main models that turn advisor off; "*" wildcard, with or without the provider. */
	disabledModels?: string[];
	[key: string]: unknown;
}

interface VerificationFileConfig {
	enabled?: boolean;
	minChangedFiles?: number;
	[key: string]: unknown;
}

interface Config {
	advisor?: AdvisorFileConfig;
	verification?: VerificationFileConfig;
	[key: string]: unknown;
}

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function advisorConfigPath(): string {
	return join(agentDir(), "subagent_advisor.json");
}

/** A broken config file reads as empty: a malformed JSON must not stop the extension from loading. */
function readConfig(): Config {
	const path = advisorConfigPath();
	if (!existsSync(path)) return {};
	try {
		return JSON.parse(readFileSync(path, "utf8")) as Config;
	} catch {
		return {};
	}
}

export function readAdvisorFileConfig(): AdvisorFileConfig {
	return readConfig().advisor ?? {};
}

// ── Shared piKit defaults ─────────────────────────────────────────────────────────────────────
// settings.json piKit.tmuxsubagent carries the durable defaults; the panel-written
// subagent_advisor.json remains the runtime store and wins per field where it has a value.
let kit: KitSection | undefined;

/** Factory-time: snapshot the shared piKit.tmuxsubagent section (read-only; the panel never writes it). */
export function loadKitConfig(pi: { getSettings(): unknown }): void {
	kit = piKitSection(pi, "tmuxsubagent");
}

function kitRaw(key: string): unknown {
	return kit?.[key];
}

export function kitStringField(key: string): string | undefined {
	const v = kitRaw(key);
	return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function readVerificationFileConfig(): VerificationFileConfig {
	return readConfig().verification ?? {};
}

export interface VerificationSettings {
	enabled: boolean;
	minChangedFiles: number;
}

/** Rounds one human reply buys. Fixed in code on purpose: a brake tunable in the same JSON is not a brake. */
export const ROUND_LIMIT = 3;

/** Consecutive FAILs after which the round asks for triage instead of another blind fix. */
export const FAIL_SOFT_LIMIT = 2;

const positiveInt = (v: unknown, fallback: number): number =>
	typeof v === "number" && v > 0 ? Math.floor(v) : fallback;

export function resolveVerification(): VerificationSettings {
	const v = readVerificationFileConfig();
	// Per-field precedence: panel file > piKit.tmuxsubagent > built-in default.
	const kitEnabled = kitRaw("verificationEnabled");
	const kitMin = kitRaw("verificationMinChangedFiles");
	const enabled = v.enabled ?? (typeof kitEnabled === "boolean" ? kitEnabled : true);
	const min =
		v.minChangedFiles !== undefined
			? positiveInt(v.minChangedFiles, 3)
			: typeof kitMin === "number" && kitMin > 0
				? Math.floor(kitMin)
				: 3;
	return { enabled, minChangedFiles: min };
}

/** Read-modify-write: keys this extension does not own must survive a write. */
export function writeVerificationConfig(patch: { enabled?: boolean }): void {
	const path = advisorConfigPath();
	const cfg = readConfig();
	const verification: VerificationFileConfig = { ...(cfg.verification ?? {}) };
	if (patch.enabled !== undefined) verification.enabled = patch.enabled;
	cfg.verification = verification;
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, path);
}

export function parseModelSpec(spec: string | undefined): { model: string; thinking?: ThinkingLevelName } {
	const s = spec?.trim();
	if (!s) return { model: "" };
	const i = s.lastIndexOf(":");
	if (i <= 0) return { model: s };
	const tail = s.slice(i + 1);
	if ((THINKING_LEVELS as readonly string[]).includes(tail)) {
		return { model: s.slice(0, i), thinking: tail as ThinkingLevelName };
	}
	return { model: s };
}

export function formatModelSpec(model: string, thinking?: string): string {
	const m = model.trim();
	return thinking ? `${m}:${thinking}` : m;
}

/** Only "*" is special; every other character is literal. */
function wildcardModelMatch(value: string, pattern: string): boolean {
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^${escaped.replace(/\*/g, ".*")}$`, "i").test(value);
}

/** A pattern with "/" is matched against provider/id, one without "/" against the bare id. */
export function isModelDisabled(patterns: readonly unknown[] | undefined, modelSpec: string | undefined): boolean {
	const model = parseModelSpec(modelSpec).model.toLowerCase();
	if (!model || !patterns) return false;
	const slash = model.indexOf("/");
	const modelId = slash >= 0 ? model.slice(slash + 1) : model;
	const fullModel = slash >= 0 ? model : `/${model}`;
	for (const raw of patterns) {
		if (typeof raw !== "string") continue;
		const pattern = raw.trim().toLowerCase();
		if (!pattern) continue;
		if (pattern.includes("/")) {
			if (wildcardModelMatch(fullModel, pattern)) return true;
		} else if (wildcardModelMatch(modelId, pattern)) {
			return true;
		}
	}
	return false;
}

function normalizeDisabledModels(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const models = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
	return models.length > 0 ? models : undefined;
}

/** Model for the next call: the panel-written file wins over piKit.tmuxsubagent.advisorModel. */
export function resolveAdvisorModel(): string | undefined {
	const m = readAdvisorFileConfig().model?.trim();
	if (m) return m;
	return kitStringField("advisorModel");
}

interface AdvisorSettings {
	enabled: boolean;
	/** undefined = off, never "use whatever model the session has". */
	model?: string;
	disabledModels?: string[] | undefined;
	/** enabled: true with no model: stays off, and session_start asks the user to set one. */
	missingModel?: boolean;
}

/** A model string turns advisor on; `enabled: true` alone does not (advisor needs a different model to be worth a round trip). */
export function resolveAdvisor(): AdvisorSettings {
	const a = readAdvisorFileConfig();
	const disabledModels =
		normalizeDisabledModels(a.disabledModels) ?? normalizeDisabledModels(kitRaw("advisorDisabledModels"));
	// Per-field precedence: panel file > piKit.tmuxsubagent > built-in defaults. An explicit
	// panel "enabled: false" wins BEFORE any model: the panel's off switch must keep working
	// even when a model is configured (panel file or piKit default).
	const kitEnabled = kitRaw("advisorEnabled");
	const enabled = a.enabled ?? (typeof kitEnabled === "boolean" ? kitEnabled : undefined);
	const model = a.model?.trim() || kitStringField("advisorModel");
	if (enabled === false) return { enabled: false, disabledModels };
	if (model) return { enabled: true, model, disabledModels };
	if (enabled === true) return { enabled: false, disabledModels, missingModel: true };
	return { enabled: false, disabledModels };
}

/** Read-modify-write: keys this extension does not own (vccCli, ...) must survive a write. `model` empty deletes it. */
export function writeAdvisorConfig(patch: { enabled?: boolean; model?: string | null }): void {
	const path = advisorConfigPath();
	const cfg = readConfig();
	const advisor: AdvisorFileConfig = { ...(cfg.advisor ?? {}) };
	if (patch.enabled !== undefined) advisor.enabled = patch.enabled;
	if (patch.model !== undefined) {
		if (patch.model) advisor.model = patch.model;
		else delete advisor.model;
	}
	cfg.advisor = advisor;
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, path);
}
