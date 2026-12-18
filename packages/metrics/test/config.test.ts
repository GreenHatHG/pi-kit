import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { DEFAULT_METRICS_CONFIG, loadConfig, readKitConfig } from "../src/config.ts";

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

describe("readKitConfig", () => {
	const kitPi = (piKit: unknown) => ({ getSettings: () => ({ piKit }) });

	test("piKit.metrics wins over the legacy file and does not flag it", () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-metrics-kit-"));
		try {
			process.chdir(directory);
			const legacy = join(directory, "extensions", "pi-metrics", "config.json");
			mkdirSync(join(directory, "extensions", "pi-metrics"), { recursive: true });
			writeFileSync(legacy, JSON.stringify({ enabled: false }), "utf8");
			const r = readKitConfig(kitPi({ metrics: { enabled: true } }));
			expect(r.config).toEqual({ enabled: true });
			expect(r.legacyFileUsed).toBe(false);
		} finally {
			process.chdir(tmpdir());
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("a malformed piKit section falls back to defaults, never throws", () => {
		expect(readKitConfig(kitPi({ metrics: "x" })).config).toEqual(DEFAULT_METRICS_CONFIG);
		expect(
			readKitConfig({
				getSettings: () => {
					throw new Error("boom");
				},
			}).config,
		).toEqual(DEFAULT_METRICS_CONFIG);
	});
});
