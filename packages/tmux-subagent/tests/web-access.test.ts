/**
 * webAccessEntry path resolution: a relative value must resolve against the agent dir
 * (~/.pi/agent), like the settings.json "packages" entries — never against pi's launch
 * cwd. The old cwd-relative existsSync silently dropped the web tools whenever pi was
 * launched outside ~/Projects/pi-kit.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadKitConfig } from "../src/core/config";
import { resolveWebAccessDir } from "../src/core/web-access";

const RELATIVE_ENTRY = "../../Projects/pi-web-access/index.ts";
let agentDirPath: string;
let prevCwd: string;

beforeAll(() => {
	agentDirPath = mkdtempSync(join(tmpdir(), "pi-sub-wa-"));
	prevCwd = process.cwd();
	// A cwd with no layout coincidence with home: the old cwd-relative check fails here.
	process.chdir(tmpdir());
});

afterAll(() => {
	process.chdir(prevCwd);
	loadKitConfig(undefined);
});

function loadWithEntry(entry: string | undefined): void {
	loadKitConfig({
		getSettings: () => ({
			piKit: { tmuxsubagent: { ...(entry ? { webAccessEntry: entry } : {}) } },
		}),
	});
}

describe("resolveWebAccessDir", () => {
	test("a relative webAccessEntry resolves against the agent dir, independent of cwd", () => {
		process.env.PI_CODING_AGENT_DIR = agentDirPath;
		loadWithEntry(RELATIVE_ENTRY);
		expect(resolveWebAccessDir()).toBe(resolve(agentDirPath, RELATIVE_ENTRY, ".."));
	});

	test("a ~-prefixed webAccessEntry expands to home", () => {
		loadWithEntry("~/Tools/pi-web-access/index.ts");
		expect(resolveWebAccessDir()).toBe(join(homedir(), "Tools/pi-web-access"));
	});

	test("an absolute webAccessEntry is used as-is", () => {
		loadWithEntry("/opt/pi-web-access/index.ts");
		expect(resolveWebAccessDir()).toBe("/opt/pi-web-access");
	});
});
