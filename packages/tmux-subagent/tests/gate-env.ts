/**
 * Temp settings.json for the config-resolution tests.
 *
 * Config lives in piKit.tmuxsubagent (settings.json), read live through the getter loadKitConfig
 * stores, so every test points that getter at a fresh temp settings.json. The pane/main distinction
 * is no longer env — see tests/helpers/argv.ts.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadKitConfig } from "../src/core/config";

export interface GateEnv {
	/** The temp dir holding settings.json. */
	dir: string;
	/** Drop the temp dir and uninstall the test getter. Call from afterEach. */
	restore(): void;
}

/** Config the gate reads by default in tests: on, and one changed file is enough to interest it. */
const DEFAULT_CONFIG = { verificationEnabled: true, verificationMinChangedFiles: 1 };

function readTempSettings(dir: string): unknown {
	try {
		return JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	} catch {
		return {};
	}
}

/** Point the config getter at a fresh temp settings.json. `config` is the piKit.tmuxsubagent section. */
export function useGateEnv(config: unknown = DEFAULT_CONFIG): GateEnv {
	const dir = mkdtempSync(join(tmpdir(), "vgate-"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ piKit: { tmuxsubagent: config } }));
	loadKitConfig({ getSettings: () => readTempSettings(dir) });
	return {
		dir,
		restore() {
			loadKitConfig(undefined);
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Rewrite the piKit.tmuxsubagent section of an existing gate env (for tests that switch mid-test). */
export function writeGateConfig(env: GateEnv, config: unknown): void {
	const root = readTempSettings(env.dir) as { piKit?: { tmuxsubagent?: unknown } };
	root.piKit = { ...(root.piKit ?? {}), tmuxsubagent: config };
	writeFileSync(join(env.dir, "settings.json"), JSON.stringify(root));
}
