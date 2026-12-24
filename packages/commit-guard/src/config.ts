import { kitBool, kitInt, kitStringArray, piKitSection } from "pi-kit-config";

/** Per-project config loading. No pi imports, so tests run without the runtime. */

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

/**
 * Durable config from the shared pi-kit settings section (settings.json `piKit.commitguard`,
 * GLOBAL file only — the legacy per-project .pi/commit-guard.json channel was removed).
 */
export function readKitConfig(): GuardConfig {
	const section = piKitSection("commitguard");
	const config = { ...DEFAULT_CONFIG };
	if (section === undefined) return config;
	config.enabled = kitBool(section, "enabled", config.enabled);
	const maxFiles = kitInt(section, "maxFiles", config.maxFiles, 1);
	if (section.maxFiles !== undefined) config.maxFiles = maxFiles;
	const maxLines = kitInt(section, "maxLines", config.maxLines, 1);
	if (section.maxLines !== undefined) config.maxLines = maxLines;
	const ignorePaths = kitStringArray(section, "ignorePaths", config.ignorePaths);
	if (Array.isArray(section.ignorePaths)) config.ignorePaths = ignorePaths;
	config.coach = kitBool(section, "coach", config.coach);
	return config;
}
