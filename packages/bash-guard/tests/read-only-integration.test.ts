import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useAgentDir } from "pi-kit-config/testing";
import { createMockRuntime, type MockRuntime } from "./helpers/mockPi";

let restoreAgentDir: (() => void) | undefined;

afterEach(() => {
	restoreAgentDir?.();
	restoreAgentDir = undefined;
});

async function setup(opts: { mode?: string; bashguard?: Record<string, unknown> } = {}): Promise<MockRuntime> {
	vi.resetModules();
	const rt = createMockRuntime();
	// Like real pi: flags and the global settings.json exist before the extension factory runs.
	if (opts.mode !== undefined) rt.setFlag("pi-kit-bash-guard-mode", opts.mode);
	if (opts.bashguard) restoreAgentDir = useAgentDir({ bashguard: opts.bashguard }).restore;
	await rt.newPlugin();
	await rt.emit("session_start", { reason: "startup" });
	return rt;
}

/** Fire a bash tool_call, the way pi does before running the command. */
function callBash(rt: MockRuntime, command: string) {
	return rt.emit("tool_call", { type: "tool_call", toolName: "bash", input: { command } });
}

beforeEach(() => {
	vi.resetModules();
});

describe("read-only fence wiring", () => {
	test("no mode: bash is untouched by the fence", async () => {
		const rt = await setup();
		const result = await callBash(rt, "pnpm test");
		// The scan/timeout logic may return undefined, but it never blocks a normal command
		expect(result?.block).toBeUndefined();
	});

	test("advisor mode: a mutating command is blocked with the fence reason", async () => {
		const rt = await setup({ mode: "advisor" });
		const result = await callBash(rt, "pnpm test");
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("[BASH READ-ONLY FENCE]");
	});

	test("advisor mode: read-only commands still run", async () => {
		const rt = await setup({ mode: "advisor" });
		for (const cmd of [
			"sed -n '1,60p' src/index.ts",
			"rg -l -m 5 advisor src/",
			"git log --oneline -n 20",
			"cd /Users/x/Projects/pi-watchdog && git status --short | head -n 20",
			'grep -rn x src/ -l; echo "exit=$?"',
			"git tag --contains HEAD",
			"bun /Users/jooooody/Projects/pi-vcc/cli/main.ts recall /tmp/s.jsonl keyword",
			"tmux -L pi-sub capture-pane -t s -p | tail -30",
		]) {
			const result = await callBash(rt, cmd);
			expect(result?.block, cmd).toBeUndefined();
		}
	});

	test("advisor mode: redirects that write a file are blocked", async () => {
		const rt = await setup({ mode: "advisor" });
		for (const cmd of ["git log > /tmp/out.txt", "pnpm test 2> /tmp/err"]) {
			const result = await callBash(rt, cmd);
			expect(result?.block, cmd).toBe(true);
			expect(result?.reason, cmd).toContain("redirect");
		}
	});

	test("advisor mode: hushing stderr still runs", async () => {
		const rt = await setup({ mode: "advisor" });
		for (const cmd of ["ls /nope 2>/dev/null | head -3", "rg -n x src/ 2>&1 | head -3"]) {
			const result = await callBash(rt, cmd);
			expect(result?.block, cmd).toBeUndefined();
		}
	});

	test("an unknown mode fails closed: all bash blocked", async () => {
		const rt = await setup({ mode: "advisr" });
		const result = await callBash(rt, "sed -n '1,5p' f");
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("unknown");
	});

	test("the fence applies even when the output guard is switched off", async () => {
		restoreAgentDir = useAgentDir({ bashguard: { enabled: false } }).restore;
		const rt = await setup({ mode: "advisor" });
		await rt.emit("session_start", { reason: "startup" });
		expect((await callBash(rt, "pnpm test"))?.block).toBe(true);
		expect((await callBash(rt, "head -n 5 f"))?.block).toBeUndefined();
	});

	test("the status bar shows the read-only fence and counts blocks", async () => {
		const rt = await setup({ mode: "advisor" });
		expect(rt.statusBars.get("bash-guard")).toBe("🛡 read-only");
		await callBash(rt, "pnpm test");
		expect(rt.statusBars.get("bash-guard")).toBe("🛡 read-only ×1");
	});

	test("the opening notice explains the fence", async () => {
		const rt = await setup({ mode: "advisor" });
		const started = await rt.startAgent();
		expect(started?.message?.content).toContain("[READ-ONLY SESSION]");
		expect(started?.message?.content).toContain("[BASH READ-ONLY FENCE]");
	});

	test("no fence notice when the mode is unset", async () => {
		const rt = await setup();
		const started = await rt.startAgent();
		expect(started?.message?.content).not.toContain("[READ-ONLY SESSION]");
	});
});
