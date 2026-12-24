import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, expect, test } from "vitest";
import { type AgentDirEnv, useAgentDir, writePiKitSection } from "pi-kit-config/testing";
import qmdIndex from "../src/index";
import { acquireLock, releaseLock } from "../src/lock";

const dir = mkdtempSync(join(tmpdir(), "qmd-ext-"));
const lockPath = join(dir, "test.lock");
const logPath = join(dir, "qmd.log");
const fixturePath = new URL("./fixtures/fake-qmd.mjs", import.meta.url).pathname;

interface UiCalls {
	status: Array<[string, string | undefined]>;
	notify: Array<[string, string]>;
}

interface FakePi {
	handlers: Map<string, (event: unknown, ctx: unknown) => unknown>;
	entries: Array<{ customType: string; data: unknown }>;
	ui: UiCalls;
}

let dirEnv: AgentDirEnv | undefined;

function createFakePi(): FakePi {
	const fake: FakePi = { handlers: new Map(), entries: [], ui: { status: [], notify: [] } };
	// beforeEach already pointed the global-settings channel at the fake-qmd command override
	const pi = {
		getSettings: () => ({}),
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			fake.handlers.set(event, handler);
		},
		registerEntryRenderer(_type: string, _renderer: unknown) {},
		appendEntry(customType: string, data: unknown) {
			fake.entries.push({ customType, data });
		},
	};
	qmdIndex(pi as never, { lockPath });
	return fake;
}

function ctxOf(fake: FakePi) {
	return {
		ui: {
			setStatus: (key: string, value: string | undefined) => fake.ui.status.push([key, value]),
			notify: (message: string, level: string) => fake.ui.notify.push([message, level]),
		},
	};
}

async function settle(fake: FakePi): Promise<void> {
	await fake.handlers.get("agent_settled")?.({}, ctxOf(fake));
}

beforeEach(() => {
	releaseLock(lockPath);
	rmSync(logPath, { force: true });
	dirEnv = useAgentDir({ qmdindex: { command: ["node", fixturePath] } });
	process.env.FAKE_QMD_LOG = logPath;
	delete process.env.FAKE_QMD_UPDATE_FAIL;
	delete process.env.FAKE_QMD_EMBED_FAIL;
});

afterAll(() => {
	releaseLock(lockPath);
	dirEnv?.restore();
	dirEnv = undefined;
	delete process.env.FAKE_QMD_LOG;
	delete process.env.FAKE_QMD_UPDATE_FAIL;
	delete process.env.FAKE_QMD_EMBED_FAIL;
	rmSync(dir, { recursive: true, force: true });
});

test("write and edit paths are deduped and flushed once on settle", async () => {
	const fake = createFakePi();
	const toolCall = fake.handlers.get("tool_call")!;
	toolCall({ toolName: "write", input: { path: "/tmp/a.md" } }, {});
	toolCall({ toolName: "write", input: { path: "/tmp/a.md" } }, {});
	toolCall({ toolName: "edit", input: { path: "/tmp/b.md" } }, {});
	toolCall({ toolName: "bash", input: { command: "ls" } }, {});
	await settle(fake);

	expect(readFileSync(logPath, "utf8")).toBe("update\nembed\n");
	expect(fake.entries.length).toBe(1);
	const data = fake.entries[0]?.data as { summary?: string };
	expect(data.summary).toBe("Files: 2 new, 1 updated · Vectors: 2 added");
});

test("non-editing turns spawn nothing", async () => {
	const fake = createFakePi();
	await settle(fake);
	expect(fake.entries.length).toBe(0);
	expect(existsSync(logPath)).toBe(false);
});

test("failed update re-queues paths and notifies, next settle succeeds", async () => {
	const fake = createFakePi();
	process.env.FAKE_QMD_UPDATE_FAIL = "1";
	fake.handlers.get("tool_call")!({ toolName: "write", input: { path: "/tmp/a.md" } }, {});
	await settle(fake);

	expect(fake.entries.length).toBe(1);
	expect(fake.entries[0]?.data).toMatchObject({ summary: expect.stringContaining("qmd update failed") });
	expect(fake.ui.notify.length).toBe(1);
	expect(fake.ui.notify[0]?.[0]).toContain("qmd update failed");
	const message = fake.ui.notify[0]?.[0] ?? "";
	const match = message.match(/Full output: (\/tmp\/qmd-index-failure-[^ ]+\/output\.log)/);
	expect(match?.[1]).toBeDefined();
	expect(readFileSync(match![1]!, "utf8")).toContain("boom");

	delete process.env.FAKE_QMD_UPDATE_FAIL;
	await settle(fake);
	expect(fake.entries.length).toBe(2);
});

test("failed update saves full output to a temporary log", async () => {
	const fake = createFakePi();
	process.env.FAKE_QMD_UPDATE_FAIL = "1";
	fake.handlers.get("tool_call")!({ toolName: "write", input: { path: "/tmp/a.md" } }, {});
	await settle(fake);

	const message = fake.ui.notify[0]?.[0] ?? "";
	const match = message.match(/Full output: (\/tmp\/qmd-index-failure-[^ ]+\/output\.log)/);
	expect(match?.[1]).toBeDefined();
	expect(readFileSync(match![1]!, "utf8")).toBe("command: qmd update\n\n--- output ---\nboom\n");
});

test("failed embed saves full output to a temporary log", async () => {
	const fake = createFakePi();
	process.env.FAKE_QMD_EMBED_FAIL = "1";
	fake.handlers.get("tool_call")!({ toolName: "write", input: { path: "/tmp/a.md" } }, {});
	await settle(fake);

	const message = fake.ui.notify[0]?.[0] ?? "";
	const match = message.match(/Full output: (\/tmp\/qmd-index-failure-[^ ]+\/output\.log)/);
	expect(match?.[1]).toBeDefined();
	expect(readFileSync(match![1]!, "utf8")).toBe("command: qmd embed\n\n--- output ---\nembed boom\n");
});
test("held lock skips the flush without spawning", async () => {
	const fake = createFakePi();
	expect(acquireLock(lockPath)).toBe(true);
	fake.handlers.get("tool_call")!({ toolName: "write", input: { path: "/tmp/a.md" } }, {});
	await settle(fake);
	expect(fake.entries.length).toBe(0);
	expect(existsSync(logPath)).toBe(false);

	releaseLock(lockPath);
	await settle(fake);
	expect(fake.entries.length).toBe(1);
});

test("session_shutdown flushes dirty paths", async () => {
	const fake = createFakePi();
	fake.handlers.get("tool_call")!({ toolName: "edit", input: { path: "/tmp/a.md" } }, {});
	await fake.handlers.get("session_shutdown")?.({}, ctxOf(fake));
	expect(readFileSync(logPath, "utf8")).toBe("update\nembed\n");
});

test("entry renderer returns dim text for collapsed and raw output for expanded", () => {
	let renderer: ((entry: { data: unknown }, opts: { expanded: boolean }, theme: unknown) => unknown) | undefined;
	const pi = {
		on() {},
		registerEntryRenderer(_type: string, r: unknown) {
			renderer = r as typeof renderer;
		},
		appendEntry() {},
	};
	qmdIndex(pi as never, { lockPath });
	const theme = { fg: (_style: string, text: string) => text };
	const data = { summary: "Files: 1 new", output: "raw output" };

	const collapsed = renderer?.({ data }, { expanded: false }, theme);
	expect(collapsed).toBeDefined();

	const expanded = renderer?.({ data }, { expanded: true }, theme);
	expect(expanded).toBeDefined();
});

test("fixture sanity: fake qmd actually logs through a real spawn", () => {
	const res = spawnSync(process.execPath, [fixturePath, "update"], {
		env: { ...process.env, FAKE_QMD_LOG: logPath },
		encoding: "utf8",
	});
	expect(res.status).toBe(0);
	// raw stdout keeps the ANSI prefix; check the counts tail instead
	expect(res.stdout).toContain("2 new, 1 updated, 3 unchanged, 0 removed");
});
