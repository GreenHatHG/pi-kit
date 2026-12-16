import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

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
