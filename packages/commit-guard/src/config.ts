import { kitBool, kitInt, kitStringArray, piKitSection } from "pi-kit-config";

/** Per-project config loading. No pi imports, so tests run without the runtime. */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Legacy per-project config file: <cwd>/.pi/commit-guard.json. Superseded by piKit.commitguard. */
const CONFIG_FILENAME = "commit-guard.json";

export interface GuardConfig {
	enabled: boolean;
	/** Max changed files vs HEAD allowed before the guard flags "over". */
	maxFiles: number;
	/** Max added+deleted lines vs HEAD allowed before the guard flags "over". */
	maxLines: number;
	/** gitignore-style patterns ignored when counting (lockfiles, bundles, ...). */
	ignorePaths: string[];
	/** Inject the "split your work" discipline into the system prompt each run. */
	coach: boolean;
}

export const DEFAULT_CONFIG: GuardConfig = {
	enabled: true,
	maxFiles: 10,
	maxLines: 400,
	ignorePaths: ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "*.lock", "*.min.js"],
	coach: true,
};

export interface KitConfigResult {
	config: GuardConfig;
	/** True when the legacy .pi/commit-guard.json file was actually read (piKit.commitguard absent). */
	legacyFileUsed: boolean;
}

/**
 * Durable config from the shared pi-kit settings section (settings.json `piKit.commitguard`).
 * The legacy per-project file is only read when the piKit subsection is absent, so existing
 * projects keep working while they migrate.
 */
export async function readKitConfig(pi: { getSettings(): unknown }, cwd: string): Promise<KitConfigResult> {
	const section = piKitSection(pi, "commitguard");
	const legacy = await loadLegacyFileConfig(cwd);
	if (section === undefined) return { config: legacy.config, legacyFileUsed: legacy.fileUsed };
	const config = { ...DEFAULT_CONFIG };
	config.enabled = kitBool(section, "enabled", config.enabled);
	const maxFiles = kitInt(section, "maxFiles", config.maxFiles, 1);
	if (section.maxFiles !== undefined) config.maxFiles = maxFiles;
	const maxLines = kitInt(section, "maxLines", config.maxLines, 1);
	if (section.maxLines !== undefined) config.maxLines = maxLines;
	const ignorePaths = kitStringArray(section, "ignorePaths", config.ignorePaths);
	if (Array.isArray(section.ignorePaths)) config.ignorePaths = ignorePaths;
	config.coach = kitBool(section, "coach", config.coach);
	return { config, legacyFileUsed: false };
}

/** Legacy file; missing or malformed yields defaults. Unknown keys ignored; wrong-typed fields fall back per-field. */
async function loadLegacyFileConfig(cwd: string): Promise<{ config: GuardConfig; fileUsed: boolean }> {
	const config = { ...DEFAULT_CONFIG };
	try {
		const raw = await readFile(join(cwd, ".pi", CONFIG_FILENAME), "utf8");
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (typeof parsed.enabled === "boolean") config.enabled = parsed.enabled;
		if (typeof parsed.maxFiles === "number" && parsed.maxFiles > 0 && Number.isFinite(parsed.maxFiles)) {
			config.maxFiles = Math.floor(parsed.maxFiles);
		}
		if (typeof parsed.maxLines === "number" && parsed.maxLines > 0 && Number.isFinite(parsed.maxLines)) {
			config.maxLines = Math.floor(parsed.maxLines);
		}
		if (Array.isArray(parsed.ignorePaths)) {
			const paths = parsed.ignorePaths.filter((p): p is string => typeof p === "string");
			if (paths.length > 0) config.ignorePaths = paths;
		}
		if (typeof parsed.coach === "boolean") config.coach = parsed.coach;
		return { config, fileUsed: true };
	} catch {
		// Missing or malformed config: defaults apply.
	}
	return { config, fileUsed: false };
}
