import { vi } from "vitest";
import { useAgentDir } from "pi-kit-config/testing";
import { createMockRuntime, type MockRuntime } from "./mockPi";

export let rt: MockRuntime;
let restoreAgentDir: (() => void) | undefined;

/** Fake timers MUST be active before setup(): session_start arms the 1s tick interval. */
export async function setup(kit: { runlimit?: Record<string, unknown> } = {}) {
	vi.useFakeTimers();
	restoreAgentDir?.();
	restoreAgentDir = undefined;
	rt = createMockRuntime();
	if (Object.keys(kit).length > 0) restoreAgentDir = useAgentDir(kit).restore;
	const m = await import("../../src/index.ts");
	m.default(rt.pi);
	await rt.emit("session_start", { reason: "startup" });
	return m;
}

export function teardown() {
	vi.useRealTimers();
	restoreAgentDir?.();
	restoreAgentDir = undefined;
}

/** A stream delta event at the current (fake) clock. */
export const delta = (type = "thinking_delta") => ({
	type,
	assistantMessageEvent: { type, delta: "x" },
});

/** Simulate a stream that emits a delta every 500ms and finishes `spanMs` later. */
export async function streamFor(spanMs: number) {
	vi.advanceTimersByTime(1);
	await rt.emit("message_update", delta());
	for (let t = 500; t < spanMs; t += 500) {
		vi.advanceTimersByTime(500);
		await rt.emit("message_update", delta());
	}
	vi.advanceTimersByTime(spanMs % 500);
	await rt.emit("message_update", { type: "done", assistantMessageEvent: { type: "done" } });
	await rt.emit("message_end", { message: { role: "assistant", content: [] } });
}

export async function toolFor(spanMs: number, name = "bash", args: unknown = {}) {
	await rt.emit("tool_execution_start", { toolCallId: "t", toolName: name, args });
	vi.advanceTimersByTime(spanMs);
	await rt.emit("tool_execution_end", { toolCallId: "t", result: {}, isError: false });
}

/** The run settles after an abort; the queued steer is delivered then. */
export async function settle() {
	await rt.emit("agent_settled", { aborted: true });
}
