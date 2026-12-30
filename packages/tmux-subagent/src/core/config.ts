import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir, piKitSection } from "pi-kit-config";
import { DEFAULT_MAX_ROUNDS } from "../launch/verdict";

export { agentDir };

export const DEFAULT_DELIVERABLE_WRITE_CHUNK_MAX_CHARS = 4000;

export type DeliverableWriteMode = "single" | "chunked";

export interface DeliverableWriteOptions {
	maxChar?: number | undefined;
	writeMode?: DeliverableWriteMode | undefined;
}

/** Resolve the cap for one launch. A request max_char always enables chunking. */
export function resolveDeliverableWriteLimit(options: DeliverableWriteOptions = {}): number | undefined {
	if (typeof options.maxChar === "number" && Number.isInteger(options.maxChar) && options.maxChar > 0) {
		return options.maxChar;
	}
	if (options.writeMode === "single") return undefined;
	if (options.writeMode === "chunked") {
		return resolveDeliverableWriteChunkMaxChars() ?? DEFAULT_DELIVERABLE_WRITE_CHUNK_MAX_CHARS;
	}
	return resolveDeliverableWriteChunkMaxChars();
}
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevelName = (typeof THINKING_LEVELS)[number];

// ── Shared piKit config ───────────────────────────────────────────────────────────────────────
// piKit.tmuxsubagent in the GLOBAL settings.json is the only config channel, read from disk on
// every resolve (shared reader: pi-kit-config). Reads stay live: a /advisor panel change applies
// next call and /verification applies immediately; only the advisor tool's registration is fixed
// at pi start — which is exactly why the channel is the file and not pi.getSettings(): that
// throws while extension factories run.

/** The piKit.tmuxsubagent section; undefined when settings are unavailable (fall back to defaults). */
function kitSection() {
	return piKitSection("tmuxsubagent");
}

function kitRaw(key: string): unknown {
	return kitSection()?.[key];
}

export function kitStringField(key: string): string | undefined {
	const v = kitRaw(key);
	return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

export function resolveDeliverableWriteChunkMaxChars(): number | undefined {
	const value = kitRaw("deliverableWriteChunkMaxChars");
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** Advisor round budget (assistant messages); 0 = unlimited, still bounded by the 30-min fork timeout. */
export function resolveAdvisorMaxRounds(): number {
	const v = kitRaw("advisorMaxRounds");
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_MAX_ROUNDS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Patch piKit.tmuxsubagent in the GLOBAL settings.json (the panel's persist path — and the only
 * read channel). Read-modify-write: keys outside piKit.tmuxsubagent must survive.
 */
function writeKitTmuxSubagent(patch: Record<string, unknown>): void {
	const path = join(agentDir(), "settings.json");
	let root: Record<string, unknown> = {};
	if (existsSync(path)) {
		try {
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (isRecord(parsed)) root = parsed;
		} catch {
			throw new Error("settings.json is not valid JSON; fix it by hand before the panel can write");
		}
	}
	const kit = isRecord(root.piKit) ? { ...root.piKit } : {};
	const sub = isRecord(kit.tmuxsubagent) ? { ...kit.tmuxsubagent } : {};
	for (const [key, value] of Object.entries(patch)) {
		if (value === null) delete sub[key];
		else sub[key] = value;
	}
	kit.tmuxsubagent = sub;
	root.piKit = kit;
	mkdirSync(agentDir(), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(root, null, 2)}\n`);
	renameSync(tmp, path);
}

export interface VerificationSettings {
	/** false = verification off as a whole: the gate is inert AND the tool is not exposed to the model. */
	enabled: boolean;
	minChangedFiles: number;
	/** Which layer decided: the /verification session override, the project settings, or global/default. */
	scope: "session" | "project" | "global";
}

/** Rounds one human reply buys. Fixed in code on purpose: a brake tunable in the same JSON is not a brake. */
export const ROUND_LIMIT = 3;

/** Consecutive FAILs after which the round asks for triage instead of another blind fix. */
export const FAIL_SOFT_LIMIT = 2;

// Session-scope /verification override. Module state, not settings.json: the file is the global
// channel by design, and a session toggle must die with the session.
let sessionVerificationEnabled: boolean | undefined;

export function setSessionVerification(enabled: boolean | undefined): void {
	sessionVerificationEnabled = enabled;
}

// Project-scope value, captured once per session_start from pi.getSettings() (global+project merged;
// the project part is only there when the project is trusted). Module state, like the session
// override: getSettings() throws while factories run, so it cannot be read at load time.
let projectVerificationEnabled: boolean | undefined;

export function setProjectVerification(enabled: boolean | undefined): void {
	projectVerificationEnabled = enabled;
}

export function resolveVerification(): VerificationSettings {
	const raw = kitRaw("verificationEnabled");
	const global = typeof raw === "boolean" ? raw : true;
	const min = kitRaw("verificationMinChangedFiles");
	return {
		enabled: sessionVerificationEnabled ?? projectVerificationEnabled ?? global,
		minChangedFiles: typeof min === "number" && min > 0 ? Math.floor(min) : 3,
		scope:
			sessionVerificationEnabled !== undefined
				? "session"
				: projectVerificationEnabled !== undefined
					? "project"
					: "global",
	};
}

/** verificationEnabled from the GLOBAL settings.json only; undefined = unset (default on). */
export function readGlobalVerification(): boolean | undefined {
	const raw = kitRaw("verificationEnabled");
	return typeof raw === "boolean" ? raw : undefined;
}

/** Write piKit.tmuxsubagent.verificationEnabled (the /verification --global persist path). */
export function writeVerificationConfig(patch: { enabled?: boolean }): void {
	if (patch.enabled !== undefined) writeKitTmuxSubagent({ verificationEnabled: patch.enabled });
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

/** Model for the next call: read live, so a /advisor panel change applies next call. */
export function resolveAdvisorModel(): string | undefined {
	return kitStringField("advisorModel");
}

/** The persisted advisor on/off switch; undefined = never set (model presence decides). */
export function readAdvisorSwitch(): boolean | undefined {
	const v = kitRaw("advisorEnabled");
	return typeof v === "boolean" ? v : undefined;
}

interface AdvisorSettings {
	enabled: boolean;
	/** undefined = off, never "use whatever model the session has". */
	model?: string;
	disabledModels?: string[] | undefined;
	/** enabled: true with no model: stays off, and session_start asks the user to set one. */
	missingModel?: boolean;
}

/** A model string turns advisor on; `advisorEnabled: true` alone does not (advisor needs a different model to be worth a round trip). */
export function resolveAdvisor(): AdvisorSettings {
	const disabledModels = normalizeDisabledModels(kitRaw("advisorDisabledModels"));
	const kitEnabled = kitRaw("advisorEnabled");
	const enabled = typeof kitEnabled === "boolean" ? kitEnabled : undefined;
	const model = kitStringField("advisorModel");
	if (enabled === false) return { enabled: false, disabledModels };
	if (model) return { enabled: true, model, disabledModels };
	if (enabled === true) return { enabled: false, disabledModels, missingModel: true };
	return { enabled: false, disabledModels };
}

/** Write piKit.tmuxsubagent (the /advisor panel's persist path). `model: null` deletes the key. */
export function writeAdvisorConfig(patch: { enabled?: boolean; model?: string | null }): void {
	const out: Record<string, unknown> = {};
	if (patch.enabled !== undefined) out.advisorEnabled = patch.enabled;
	if (patch.model !== undefined) out.advisorModel = patch.model;
	if (Object.keys(out).length > 0) writeKitTmuxSubagent(out);
}
