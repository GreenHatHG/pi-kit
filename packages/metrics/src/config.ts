import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { kitBool, piKitSection } from "pi-kit-config";

const CONFIG_FILE_NAME = "config.json";
const UTF8_ENCODING = "utf8";
const FILE_NOT_FOUND_CODE = "ENOENT";

interface MetricsConfig {
	enabled: boolean;
}

export const DEFAULT_METRICS_CONFIG: MetricsConfig = { enabled: true };

/** Returns the pi-metrics config file path. */
export function configPath(agentDir = getAgentDir()): string {
	return join(agentDir, "extensions", "pi-metrics", CONFIG_FILE_NAME);
}

export interface MetricsConfigResult {
	config: MetricsConfig;
	/** True when the legacy extensions/pi-metrics/config.json file was actually read (piKit.metrics absent). */
	legacyFileUsed: boolean;
	/** The legacy file exists but is malformed; the session should warn and stay enabled. */
	legacyError?: Error | undefined;
}

/**
 * Durable config from the shared pi-kit settings section (settings.json `piKit.metrics`).
 * The legacy extensions/pi-metrics/config.json is only read when the piKit subsection is
 * absent, so an existing install keeps working while it migrates.
 */
export function readKitConfig(pi: { getSettings(): unknown }): MetricsConfigResult {
	const section = piKitSection(pi, "metrics");
	if (section !== undefined) {
		return { config: { enabled: kitBool(section, "enabled", DEFAULT_METRICS_CONFIG.enabled) }, legacyFileUsed: false };
	}
	try {
		const config = loadConfig();
		return { config, legacyFileUsed: existsSync(configPath()) };
	} catch (error) {
		return {
			config: { ...DEFAULT_METRICS_CONFIG },
			legacyFileUsed: true,
			legacyError: error instanceof Error ? error : new Error(String(error)),
		};
	}
}

/** Reads the config file; a missing file means defaults. Unknown fields are ignored, a bad `enabled` disables loading. */
export function loadConfig(path = configPath()): MetricsConfig {
	try {
		const raw = JSON.parse(readFileSync(path, UTF8_ENCODING)) as Record<string, unknown>;
		if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
			throw new Error("enabled must be a boolean");
		}
		return { enabled: raw.enabled ?? DEFAULT_METRICS_CONFIG.enabled };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === FILE_NOT_FOUND_CODE) return { ...DEFAULT_METRICS_CONFIG };
		throw error;
	}
}
