/**
 * Test channel for piKit.tmuxsubagent — the shared global-settings helper from
 * pi-kit-config/testing, pre-wrapped for this package's plugin subsection.
 */
import { type AgentDirEnv, useAgentDir as useAgentDirGeneric, writePiKitSection } from "pi-kit-config/testing";

export type { AgentDirEnv };

/** Fresh temp settings.json. `config` is the piKit.tmuxsubagent section. */
export function useAgentDir(config: Record<string, unknown> = {}): AgentDirEnv {
	return useAgentDirGeneric({ tmuxsubagent: config });
}

/** Replace the piKit.tmuxsubagent section of an existing agent dir. */
export function writeAgentConfig(env: AgentDirEnv, config: unknown): void {
	writePiKitSection(env, "tmuxsubagent", config);
}
