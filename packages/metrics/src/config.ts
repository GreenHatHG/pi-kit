import { kitBool, piKitSection } from "pi-kit-config";

interface MetricsConfig {
	enabled: boolean;
}

export const DEFAULT_METRICS_CONFIG: MetricsConfig = { enabled: true };

/**
 * Durable config from the shared pi-kit settings section (settings.json `piKit.metrics`,
 * GLOBAL file only — the legacy extensions/pi-metrics/config.json channel was removed).
 */
export function readKitConfig(): MetricsConfig {
	const section = piKitSection("metrics");
	return { enabled: kitBool(section, "enabled", DEFAULT_METRICS_CONFIG.enabled) };
}
