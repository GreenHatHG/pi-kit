import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentDirEnv, useAgentDir } from "pi-kit-config/testing";
import { afterEach, describe, expect, test } from "vitest";
import { DEFAULT_METRICS_CONFIG, readKitConfig } from "../src/config.ts";

let dirEnv: AgentDirEnv | undefined;

afterEach(() => {
	dirEnv?.restore();
	dirEnv = undefined;
});

/** Point the global-settings channel at a temp settings.json with this piKit.metrics section. */
function useMetricsConfig(metrics: unknown): void {
	dirEnv = useAgentDir({ metrics });
}

test("metrics default to enabled", () => {
	expect(DEFAULT_METRICS_CONFIG).toEqual({ enabled: true });
});

describe("readKitConfig", () => {
	test("a missing piKit section gives defaults", () => {
		useMetricsConfig(undefined);
		expect(readKitConfig()).toEqual({ enabled: true });
	});

	test("piKit.metrics.controls enabled", () => {
		useMetricsConfig({ enabled: false });
		expect(readKitConfig()).toEqual({ enabled: false });
		dirEnv!.restore();
		useMetricsConfig({ enabled: true });
		expect(readKitConfig()).toEqual({ enabled: true });
	});

	test("a malformed piKit section falls back to defaults, never throws", () => {
		useMetricsConfig("x");
		expect(readKitConfig()).toEqual(DEFAULT_METRICS_CONFIG);
		writeFileSync(join(dirEnv!.dir, "settings.json"), "{not json");
		expect(readKitConfig()).toEqual(DEFAULT_METRICS_CONFIG);
	});

	test("the legacy extensions/pi-metrics/config.json file is no longer read", () => {
		// the old channel looked the file up under the agent dir — put it there for a real probe
		dirEnv = useAgentDir({});
		try {
			mkdirSync(join(dirEnv.dir, "extensions", "pi-metrics"), { recursive: true });
			writeFileSync(
				join(dirEnv.dir, "extensions", "pi-metrics", "config.json"),
				JSON.stringify({ enabled: false }),
				"utf8",
			);
			expect(readKitConfig()).toEqual({ enabled: true });
		} finally {
			dirEnv.restore();
			dirEnv = undefined;
		}
	});
});
