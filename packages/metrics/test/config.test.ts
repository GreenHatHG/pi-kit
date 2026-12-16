import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { DEFAULT_METRICS_CONFIG, loadConfig } from "../src/config.ts";

test("metrics default to enabled", () => {
	expect(DEFAULT_METRICS_CONFIG).toEqual({ enabled: true });
});

test("a missing config file falls back to defaults, a present file wins", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-metrics-config-"));
	const path = join(directory, "extensions", "pi-metrics", "config.json");
	try {
		expect(loadConfig(path)).toEqual({ enabled: true });
		mkdirSync(join(directory, "extensions", "pi-metrics"), { recursive: true });
		writeFileSync(path, JSON.stringify({ enabled: false }), "utf8");
		expect(loadConfig(path)).toEqual({ enabled: false });
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("unknown fields are ignored, a non-boolean enabled is rejected", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-metrics-config-"));
	const path = join(directory, "config.json");
	try {
		writeFileSync(path, JSON.stringify({ enabled: true, display: "on-stop" }), "utf8");
		expect(loadConfig(path)).toEqual({ enabled: true });
		writeFileSync(path, JSON.stringify({ enabled: "yes" }), "utf8");
		expect(() => loadConfig(path)).toThrow(/enabled must be a boolean/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
