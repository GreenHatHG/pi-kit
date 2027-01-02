import { describe, expect, it } from "vitest";
import { rt, settle, setup, teardown } from "./helpers/runtime";

describe("repeated identical tool-call breaker", () => {
	/** One completed tool call: start → end with the given result. Unique ids per call. */
	let callSeq = 0;
	async function toolCall(opts: { name?: string; args?: unknown; result?: unknown; isError?: boolean }) {
		callSeq++;
		const id = `call-${callSeq}`;
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await rt.emit("tool_execution_start", {
			toolCallId: id,
			toolName: opts.name ?? "get_search_content",
			args: opts.args ?? {},
		});
		await rt.emit("tool_execution_end", {
			toolCallId: id,
			toolName: opts.name ?? "get_search_content",
			result: opts.result ?? "same doc text",
			isError: opts.isError ?? false,
		});
		await rt.emit("message_update", { type: "done", assistantMessageEvent: { type: "done" } });
	}

	it("REGRESSION (2026-12-10 pi-kit research session): 13 identical get_search_content calls abort and steer", async () => {
		// The real incident: 7 minutes of the same paginated fetch returning the same doc
		// header, identical args {responseId}, byte-identical results.
		await setup({ runlimit: { maxrunMinutes: 30 } });
		for (let i = 0; i < 13; i++) {
			await toolCall({ args: { responseId: "mxhjjij5owyt1h" }, result: "# Extensions doc body" });
		}
		expect(rt.aborts).toHaveLength(1);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const { message, options } = rt.sentMessages[0]!;
		expect(message.customType).toBe("run-limit-tool-loop");
		expect(message.content).toContain("[Automated tool-call-loop breaker");
		expect(message.content).toContain('"get_search_content"');
		expect(options).toEqual({ triggerTurn: true });
		teardown();
	});

	it("fires one call earlier on identical error results (calibrated: error loops are pure waste)", async () => {
		await setup({ runlimit: { maxrunMinutes: 30 } });
		for (let i = 0; i < 3; i++) {
			await toolCall({ name: "fetch_content", args: { mode: "raw" }, result: "Error: No URL provided", isError: true });
		}
		expect(rt.aborts).toHaveLength(1);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		teardown();
	});

	it("REGRESSION (2027-01-01 assembleDebug loop): identical bash output with varying structuredContent still fires", async () => {
		// Real bash results carry structuredContent.wall_time_seconds and details that differ on
		// every call; only the model-facing content text must decide an identical-result run.
		await setup({ runlimit: { maxrunMinutes: 30 } });
		for (let i = 0; i < 4; i++) {
			await toolCall({
				name: "bash",
				args: { command: "cd proj && ./gradlew assembleDebug -q 2>&1 | tail -15; ls -la apk" },
				result: {
					content: [{ type: "text", text: "-rw-r--r--@ 1 me staff 25050834 Jan 1 14:55 app-debug.apk" }],
					details: {},
					structuredContent: { output: "", truncated: false, exit_code: 0, wall_time_seconds: 0.1 * i },
				},
			});
		}
		expect(rt.aborts).toHaveLength(1);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		teardown();
	});

	it("identical args with DIFFERING results never fire (legit bash exploration re-runs)", async () => {
		await setup({ runlimit: { maxrunMinutes: 30 } });
		for (let i = 0; i < 20; i++) {
			await toolCall({ name: "bash", args: { command: "grep -rn pattern src" }, result: `match ${i}` });
		}
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("healthy non-consecutive repeats never fire (re-read after edit is fine)", async () => {
		await setup({ runlimit: { maxrunMinutes: 30 } });
		for (let i = 0; i < 6; i++) {
			await toolCall({ name: "read", args: { path: "src/index.ts" }, result: "file body" });
			await toolCall({ name: "bash", args: { command: "git diff HEAD" }, result: "diff text" });
		}
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("control tools (watchdog decide/stop) never fire even on identical repeats", async () => {
		await setup({ runlimit: { maxrunMinutes: 30 } });
		for (let i = 0; i < 8; i++) {
			await toolCall({ name: "watchdog_decide", args: { decision: "continue" }, result: "ok" });
		}
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("a real user message re-arms the call-loop breaker", async () => {
		await setup({ runlimit: { maxrunMinutes: 30 } });
		for (let i = 0; i < 4; i++) {
			await toolCall({ args: { responseId: "x" }, result: "doc" });
		}
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		await rt.emit("message_start", {
			message: { role: "user", content: [{ type: "text", text: "try fetching again" }] },
		});
		for (let i = 0; i < 4; i++) {
			await toolCall({ args: { responseId: "x" }, result: "doc" });
		}
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		expect(rt.aborts).toHaveLength(2);
		teardown();
	});

	it("maxcall=0 disables the call-loop breaker", async () => {
		await setup({ runlimit: { maxrunMinutes: 30, maxcall: 0 } });
		for (let i = 0; i < 10; i++) {
			await toolCall({ args: { responseId: "x" }, result: "doc" });
		}
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("the fuse and the call-loop breaker latch independently", async () => {
		// the loop breaker fires once per exchange even while the fuse still has budget
		await setup({ runlimit: { maxrunMinutes: 1 } });
		for (let i = 0; i < 4; i++) {
			await toolCall({ args: { responseId: "x" }, result: "doc" });
		}
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		for (let i = 0; i < 4; i++) {
			await toolCall({ args: { responseId: "x" }, result: "doc" });
		}
		// second run latched (one per exchange), and the few seconds of tool time never hit 1min
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		teardown();
	});
});
