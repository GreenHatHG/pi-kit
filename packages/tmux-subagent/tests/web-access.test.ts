/**
 * webAccessEntry path resolution: a relative value must resolve against the agent dir
 * (~/.pi/agent), like the settings.json "packages" entries — never against pi's launch
 * cwd. The old cwd-relative existsSync silently dropped the web tools whenever pi was
 * launched outside ~/Projects/pi-kit.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { resolveWebAccessDir } from "../src/core/web-access";

const RELATIVE_ENTRY = "../../Projects/pi-web-access/index.ts";
let agentDirPath: string;
let prevCwd: string;
let prevAgentDir: string | undefined;

beforeAll(() => {
	agentDirPath = mkdtempSync(join(tmpdir(), "pi-sub-wa-"));
	prevCwd = process.cwd();
	prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	// A cwd with no layout coincidence with home: the old cwd-relative check fails here.
	process.chdir(tmpdir());
	process.env.PI_CODING_AGENT_DIR = agentDirPath;
});

afterAll(() => {
	process.chdir(prevCwd);
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
});

function loadWithEntry(entry: string | undefined): void {
	writeFileSync(
		join(agentDirPath, "settings.json"),
		JSON.stringify({ piKit: { tmuxsubagent: { ...(entry ? { webAccessEntry: entry } : {}) } } }),
	);
}

describe("resolveWebAccessDir", () => {
	test("a relative webAccessEntry resolves against the agent dir, independent of cwd", () => {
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
