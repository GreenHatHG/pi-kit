/**
 * Test helper for the global-settings channel: point PI_CODING_AGENT_DIR at a fresh temp
 * settings.json, so tests write the same file the runtime reads.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface AgentDirEnv {
	/** The temp dir holding settings.json. */
	dir: string;
	/** Drop the temp dir and restore PI_CODING_AGENT_DIR. Call from afterEach. */
	restore(): void;
}

export function readTempSettings(dir: string): unknown {
	try {
		return JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	} catch {
		return {};
	}
}

/** Fresh temp agent dir with settings.json. `piKit` is the whole piKit section. */
export function useAgentDir(piKit: Record<string, unknown> = {}): AgentDirEnv {
	const dir = mkdtempSync(join(tmpdir(), "pi-kit-agent-dir-"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ piKit }));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	return {
		dir,
		restore() {
			if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prev;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Replace one plugin's subsection of piKit in an existing agent dir (tests that switch mid-test). */
export function writePiKitSection(env: AgentDirEnv, plugin: string, section: unknown): void {
	const root = readTempSettings(env.dir) as { piKit?: Record<string, unknown> };
	root.piKit = { ...(root.piKit ?? {}), [plugin]: section };
	writeFileSync(join(env.dir, "settings.json"), JSON.stringify(root));
}
