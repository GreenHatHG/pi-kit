// Shared runtime reader for the pi-kit settings section. The ONLY config channel is the
// piKit.<plugin> subsection of the GLOBAL settings.json (~/.pi/agent/settings.json, or
// PI_CODING_AGENT_DIR), read from disk on every call. Project-level piKit overrides are
// deliberately not supported HERE: pi's ExtensionAPI only exposes global+project merged settings,
// pi.getSettings() throws while extension factories run, and the in-app config panels persist
// to the global file — so the global file is the single source reads and writes both use.
// (Exception: tmuxsubagent's verificationEnabled reads the merged settings via pi.getSettings()
// at session_start, which also picks up a trusted project's .pi/settings.json.)
// Reads never throw: a missing/broken settings file yields undefined, and scalar coercion
// falls back per field, so a broken key degrades to the default instead of disabling the plugin.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type KitSection = Record<string, unknown>;

/** The pi config dir (settings.json lives here). Tests point PI_CODING_AGENT_DIR at a temp dir. */
export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `<plugin>` subsection of piKit in the GLOBAL settings.json; undefined when missing/broken. */
export function piKitSection(plugin: string): KitSection | undefined {
	let raw: string;
	try {
		raw = readFileSync(join(agentDir(), "settings.json"), "utf8");
	} catch {
		return undefined;
	}
	try {
		const settings: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
		if (!isRecord(settings)) return undefined;
		const kit = settings.piKit;
		if (!isRecord(kit)) return undefined;
		const section = kit[plugin];
		return isRecord(section) ? section : undefined;
	} catch {
		return undefined;
	}
}

/** Whole numbers only; anything else (or below `min`) falls back. 0 is a valid value where allowed. */
export function kitInt(
	section: KitSection | undefined,
	key: string,
	fallback: number,
	min = 0,
): number {
	const value = section?.[key];
	if (typeof value !== "number" || !Number.isFinite(value) || value < min)
		return fallback;
	return Math.floor(value);
}

export function kitBool(
	section: KitSection | undefined,
	key: string,
	fallback: boolean,
): boolean {
	const value = section?.[key];
	return typeof value === "boolean" ? value : fallback;
}

export function kitString(
	section: KitSection | undefined,
	key: string,
	fallback: string,
): string {
	const value = section?.[key];
	return typeof value === "string" && value.trim() !== "" ? value : fallback;
}

export function kitStringArray(
	section: KitSection | undefined,
	key: string,
	fallback: string[],
): string[] {
	const value = section?.[key];
	return Array.isArray(value) && value.every((item) => typeof item === "string")
		? (value as string[])
		: fallback;
}
