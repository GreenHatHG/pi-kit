/**
 * The config channel is piKit.tmuxsubagent in the GLOBAL settings.json, read from disk on every
 * resolve. resolveAdvisor() runs in the extension factory, where pi.getSettings() throws — which
 * is exactly why the channel is the file and not the ExtensionAPI.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readAdvisorSwitch, resolveAdvisor } from "../src/core/config";
import { useAgentDir } from "./helpers/agent-dir";

const CONFIG = {
	piKit: { tmuxsubagent: { advisorEnabled: true, advisorModel: "test/advisor-model:max" } },
};

function useRawAgentDir(settings: unknown): () => void {
	const dir = mkdtempSync(join(tmpdir(), "advisor-load-"));
	if (settings !== undefined) writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	return () => {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	};
}

describe("advisor config from the global settings.json", () => {
	it("resolves on with advisorEnabled + advisorModel set", () => {
		const restore = useRawAgentDir(CONFIG);
		try {
			expect(resolveAdvisor()).toMatchObject({ enabled: true, model: "test/advisor-model:max" });
			expect(readAdvisorSwitch()).toBe(true);
		} finally {
			restore();
		}
	});

	it("degrades to off on malformed settings.json", () => {
		const restore = useRawAgentDir(undefined);
		writeFileSync(join(process.env.PI_CODING_AGENT_DIR as string, "settings.json"), "{not json");
		try {
			expect(resolveAdvisor()).toMatchObject({ enabled: false });
			expect(readAdvisorSwitch()).toBeUndefined();
		} finally {
			restore();
		}
	});

	it("degrades to off when settings.json is missing", () => {
		const restore = useRawAgentDir(undefined);
		try {
			expect(resolveAdvisor()).toMatchObject({ enabled: false });
		} finally {
			restore();
		}
	});

	it("stays off with advisorEnabled true but no model (missingModel path)", () => {
		const env = useAgentDir({ advisorEnabled: true });
		try {
			expect(resolveAdvisor()).toMatchObject({ enabled: false, missingModel: true });
		} finally {
			env.restore();
		}
	});
});
