import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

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
	return {
		enabled: v.enabled !== false,
		minChangedFiles: positiveInt(v.minChangedFiles, 3),
	};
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

/** Model for the next call: PI_ADVISOR_MODEL wins over the config file, and `enabled` is ignored. */
export function resolveAdvisorModel(): string | undefined {
	const env = process.env.PI_ADVISOR_MODEL?.trim();
	if (env) return env;
	const m = readAdvisorFileConfig().model?.trim();
	return m || undefined;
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
	const disabledModels = normalizeDisabledModels(a.disabledModels);
	const env = process.env.PI_ADVISOR_MODEL?.trim();
	if (env) return { enabled: true, model: env, disabledModels };
	if (a.enabled === false) return { enabled: false, disabledModels };
	if (a.model?.trim()) return { enabled: true, model: a.model.trim(), disabledModels };
	if (a.enabled === true) return { enabled: false, disabledModels, missingModel: true };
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
