/**
 * Temp settings.json for the config-resolution tests.
 *
 * Config lives in piKit.tmuxsubagent of the GLOBAL settings.json (the only channel), so every test
 * points PI_CODING_AGENT_DIR at a fresh temp settings.json. The pane/main distinction is no longer
 * env — see tests/helpers/argv.ts.
 */
import { type AgentDirEnv, useAgentDir, writeAgentConfig } from "./helpers/agent-dir";

export interface GateEnv {
	/** The temp dir holding settings.json. */
	dir: string;
	/** Drop the temp dir and restore PI_CODING_AGENT_DIR. Call from afterEach. */
	restore(): void;
}

/** Config the gate reads by default in tests: on, and one changed file is enough to interest it. */
const DEFAULT_CONFIG = { verificationEnabled: true, verificationMinChangedFiles: 1 };

/** Point the config channel at a fresh temp settings.json. `config` is the piKit.tmuxsubagent section. */
export function useGateEnv(config: unknown = DEFAULT_CONFIG): GateEnv {
	const env: AgentDirEnv = useAgentDir(config as Record<string, unknown>);
	return {
		dir: env.dir,
		restore() {
			env.restore();
		},
	};
}

/** Rewrite the piKit.tmuxsubagent section of an existing gate env (for tests that switch mid-test). */
export function writeGateConfig(env: GateEnv, config: unknown): void {
	writeAgentConfig(env, config);
}
