import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useAgentDir } from "pi-kit-config/testing";
import { afterEach, describe, expect, it } from "vitest";
import { buildCoachText } from "../src/coach";
import { DEFAULT_CONFIG, readKitConfig } from "../src/config";
import commitGuard from "../src/index";

let restoreAgentDir: (() => void) | undefined;

afterEach(() => {
	restoreAgentDir?.();
	restoreAgentDir = undefined;
});

describe("readKitConfig", () => {
	it("returns defaults when the settings section is absent", () => {
		restoreAgentDir = useAgentDir({}).restore;
		expect(readKitConfig()).toEqual(DEFAULT_CONFIG);
	});

	it("reads piKit.commitguard", () => {
		restoreAgentDir = useAgentDir({ commitguard: { maxFiles: 3 } }).restore;
		expect(readKitConfig().maxFiles).toBe(3);
	});

	it("falls back per-field in the piKit section", () => {
		restoreAgentDir = useAgentDir({
			commitguard: { maxFiles: "ten", maxLines: -5, ignorePaths: [1, "*.lock", "ok"] },
		}).restore;
		const config = readKitConfig();
		expect(config.maxFiles).toBe(DEFAULT_CONFIG.maxFiles);
		expect(config.maxLines).toBe(DEFAULT_CONFIG.maxLines);
		// kitStringArray falls back wholesale on a mixed array: defaults, not a filtered guess
		expect(config.ignorePaths).toEqual(DEFAULT_CONFIG.ignorePaths);
	});

	it("the legacy .pi/commit-guard.json file is no longer read", async () => {
		restoreAgentDir = useAgentDir({}).restore;
		const dir = await mkdtemp(join(tmpdir(), "cg-test-"));
		const prevCwd = process.cwd();
		try {
			// the old channel looked the file up under the session cwd — run there for a real probe
			await mkdir(join(dir, ".pi"), { recursive: true });
			await writeFile(
				join(dir, ".pi", "commit-guard.json"),
				JSON.stringify({ maxFiles: 3, maxLines: 100, enabled: false, coach: false }),
				"utf8",
			);
			process.chdir(dir);
			expect(readKitConfig()).toEqual(DEFAULT_CONFIG);
		} finally {
			process.chdir(prevCwd);
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("commit-guard session flag", () => {
	it.each([undefined, "OFF", "anything"])("keeps the guard active for flag value %j", async (value) => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		let execCalls = 0;
		const pi = {
			registerFlag: () => undefined,
			getFlag: () => value,
			getSettings: () => ({}),
			on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
			exec: async () => {
				execCalls += 1;
				return { code: 1, stdout: "", stderr: "" };
			},
		};
		commitGuard(pi as never);
		await handlers.get("session_start")?.(
			{},
			{
				cwd: "/nonexistent-project-for-sure",
				ui: { setWidget: () => undefined, notify: () => undefined },
				sessionManager: { getBranch: () => [] },
			},
		);
		expect(execCalls).toBe(1);
	});

	it("registers the opt-out flag and stays inert when it is off", async () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const widgets: unknown[] = [];
		let execCalls = 0;
		const pi = {
			registerFlag: (name: string) => expect(name).toBe("pi-kit-commit-guard"),
			getFlag: () => "off",
			getSettings: () => ({}),
			on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
			exec: async () => {
				execCalls += 1;
				return { code: 0, stdout: "", stderr: "" };
			},
		};
		commitGuard(pi as never);
		const ctx = {
			cwd: "/nonexistent-project-for-sure",
			ui: { setWidget: (_key: string, value: unknown) => widgets.push(value) },
			sessionManager: { getBranch: () => [] },
		};

		await handlers.get("session_start")?.({}, ctx);
		expect(execCalls).toBe(0);
		expect(widgets.at(-1)).toBeUndefined();
		expect(await handlers.get("before_agent_start")?.({}, ctx)).toBeUndefined();
	});
});
describe("buildCoachText", () => {
	it("mentions both limits and the user-commit workflow", () => {
		const text = buildCoachText(DEFAULT_CONFIG);
		expect(text).toContain("[COMMIT SIZE GUARD]");
		expect(text).toContain("10");
		expect(text).toContain("400");
		expect(text).toContain("user");
	});
});
