import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { launchAdvisorFork } from "../src/launch/advisor-fork";

vi.mock("node:fs", () => ({
	existsSync: () => true,
	mkdirSync: vi.fn(),
	readFileSync: (path: string) =>
		path.endsWith("/exit") ? "0" : "VERDICT: PROCEED\n\nThe advisor returned its judgment.",
}));

vi.mock("../src/core/config", () => ({
	resolveAdvisorMaxRounds: () => 5,
	DEFAULT_DELIVERABLE_WRITE_CHUNK_MAX_CHARS: 4000,
}));
vi.mock("../src/core/tmux", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/core/tmux")>()),
	runTmux: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
	styleSubagentSession: vi.fn(async () => {}),
}));

afterEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
});

test.each([false, true])("advisor returns a verdict with watchdog loaded: %s", async (watchdog) => {
	vi.useFakeTimers();
	const pi = {
		getCommands: () => (watchdog ? [{ name: "watchdog", source: "extension" }] : []),
	} as unknown as ExtensionAPI;
	const consultation = launchAdvisorFork(pi, "/tmp/main-session.jsonl", "parent", "provider/model", "/tmp/verdict.ts");
	await vi.advanceTimersByTimeAsync(3000);
	expect(await consultation).toEqual({
		ok: true,
		text: "The advisor returned its judgment.",
		judgment: "The advisor returned its judgment.",
		verdict: "PROCEED",
	});
});
