/**
 * Temp agent dir for the verification-gate tests.
 *
 * The gate reads its config from PI_CODING_AGENT_DIR/subagent_advisor.json, so every test points that
 * env var at a fresh temp dir. The pane/main distinction is no longer env — see tests/helpers/argv.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface GateEnv {
	/** The temp agent dir the config file lives in. */
	dir: string;
	/** Put the real env back and delete the temp dir. Call from afterEach. */
	restore(): void;
}

/** Config the gate reads by default in tests: on, and one changed file is enough to interest it. */
const DEFAULT_CONFIG = { verification: { enabled: true, minChangedFiles: 1 } };

/** Point the gate at a fresh config file. `config` is written as-is, so a test can switch it off. */
export function useGateEnv(config: unknown = DEFAULT_CONFIG): GateEnv {
	const dir = mkdtempSync(join(tmpdir(), "vgate-"));
	const before = process.env.PI_CODING_AGENT_DIR;
	writeFileSync(join(dir, "subagent_advisor.json"), JSON.stringify(config));
	process.env.PI_CODING_AGENT_DIR = dir;
	return {
		dir,
		restore() {
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Rewrite the config file of an existing gate env (for tests that switch the gate off mid-test). */
export function writeGateConfig(env: GateEnv, config: unknown): void {
	writeFileSync(join(env.dir, "subagent_advisor.json"), JSON.stringify(config));
}
