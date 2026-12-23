import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCoachText } from "../src/coach";
import { DEFAULT_CONFIG, readKitConfig } from "../src/config";
import commitGuard from "../src/index";

const kitPi = (piKit: unknown) => ({ getSettings: () => ({ piKit }) });

describe("readKitConfig", () => {
	it("returns defaults when the settings section and the legacy file are absent", async () => {
		const r = await readKitConfig(kitPi(undefined), "/nonexistent-project-for-sure");
		expect(r.config).toEqual(DEFAULT_CONFIG);
		expect(r.legacyFileUsed).toBe(false);
	});

	it("reads piKit.commitguard and skips the legacy file", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cg-test-"));
		try {
			await mkdir(join(dir, ".pi"), { recursive: true });
			await writeFile(join(dir, ".pi", "commit-guard.json"), JSON.stringify({ maxFiles: 99 }), "utf8");
			const r = await readKitConfig(kitPi({ commitguard: { maxFiles: 3 } }), dir);
			expect(r.config.maxFiles).toBe(3);
			expect(r.legacyFileUsed).toBe(false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("falls back per-field in the piKit section", async () => {
		const r = await readKitConfig(
			kitPi({ commitguard: { maxFiles: "ten", maxLines: -5, ignorePaths: [1, "*.lock", "ok"] } }),
			"/nonexistent-project-for-sure",
		);
		expect(r.config.maxFiles).toBe(DEFAULT_CONFIG.maxFiles);
		expect(r.config.maxLines).toBe(DEFAULT_CONFIG.maxLines);
		// kitStringArray falls back wholesale on a mixed array: defaults, not a filtered guess
		expect(r.config.ignorePaths).toEqual(DEFAULT_CONFIG.ignorePaths);
	});

	it("overrides numeric limits and flags from .pi/commit-guard.json", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cg-test-"));
		try {
			await mkdir(join(dir, ".pi"), { recursive: true });
			await writeFile(
				join(dir, ".pi", "commit-guard.json"),
				JSON.stringify({ maxFiles: 3, maxLines: 100, enabled: false, coach: false }),
				"utf8",
			);
			const r = await readKitConfig(kitPi(undefined), dir);
			expect(r.config.maxFiles).toBe(3);
			expect(r.config.maxLines).toBe(100);
			expect(r.config.enabled).toBe(false);
			expect(r.config.coach).toBe(false);
			expect(r.legacyFileUsed).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("falls back per-field on wrong types", async () => {
		const dir = await mkdtemp(join(tmpdir(), "cg-test-"));
		try {
			await mkdir(join(dir, ".pi"), { recursive: true });
			await writeFile(
				join(dir, ".pi", "commit-guard.json"),
				JSON.stringify({ maxFiles: "ten", maxLines: -5, ignorePaths: [1, "*.lock", "ok"] }),
				"utf8",
			);
			const r = await readKitConfig(kitPi(undefined), dir);
			expect(r.config.maxFiles).toBe(DEFAULT_CONFIG.maxFiles);
			expect(r.config.maxLines).toBe(DEFAULT_CONFIG.maxLines);
			expect(r.config.ignorePaths).toEqual(["*.lock", "ok"]);
			expect(r.legacyFileUsed).toBe(true);
		} finally {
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
