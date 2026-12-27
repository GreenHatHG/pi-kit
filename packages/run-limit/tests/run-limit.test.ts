import { describe, expect, it, vi } from "vitest";
import { rt, settle, setup, streamFor, teardown, toolFor } from "./helpers/runtime";

describe("run-limit extension", () => {
	it("session_start with no env arms the default limit and clears the status line", async () => {
		await setup();
		expect(rt.statusBars.get("run-limit")).toBeUndefined();
	});

	it("piKit.runlimit zeros disable everything", async () => {
		await setup({ runlimit: { maxrunMinutes: 0, maxrep: 0, maxcall: 0 } });
		await streamFor(60 * 60_000);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("REGRESSION (piKit migration): a malformed piKit.runlimit section falls back to defaults and the fuse stays armed", async () => {
		// The env parser used to error-and-disable on garbage. Per-field piKit fallback must keep
		// the guard armed at defaults instead: a broken key can only weaken a limit, not disable it.
		await setup({ runlimit: "bogus" } as never);
		await streamFor(31 * 60_000);
		await settle(); // the overrun steer is held until agent_settled
		expect(rt.sentMessages.length).toBeGreaterThanOrEqual(1); // fired at the default 30m
		teardown();
	});

	it("thinking-only stream past the limit aborts and fires; re-arms once after another maxrun of work", async () => {
		await setup({ runlimit: { maxrunMinutes: 1 } });
		await streamFor(61 * 60_000);
		// two fires inside one 61min stream: at 1min and 2min of net work (max 2 per exchange)
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		const { message, options } = rt.sentMessages[0]!;
		expect(message.customType).toBe("run-limit-overrun");
		expect(message.content).toContain("[Automated run-overrun");
		expect(options).toEqual({ triggerTurn: true });
		expect(rt.aborts).toHaveLength(2); // the stuck streams were aborted

		// REGRESSION (2026-12-11 floor-gold session): the steer sent right after ctx.abort() was
		// swallowed by the aborting run — the session went idle and never continued. Now the
		// steer is held back until the aborted run settles, then delivered via triggerTurn.

		// spent: a third maxrun of work does not fire again
		await streamFor(61 * 60_000);
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		// REGRESSION (stale timer): settle must clear the status line — an aborted run never
		// emits stream "done"/tool end, so the tick kept counting a frozen ⏱ after the reply stopped.
		expect(rt.statusBars.get("run-limit")).toBeUndefined();
		teardown();
	});

	it("REGRESSION (2026-12-11 floor-gold): the steer is held until agent_settled, not sent into the aborting run", async () => {
		await setup({ runlimit: { maxrunMinutes: 1 } });
		// a fire mid-stream: the steer must NOT be sent while the run is still alive
		await streamFor(120_000);
		// the stream ended but the aborted run has not settled yet: nothing delivered
		expect(rt.sentMessages).toHaveLength(0);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const { message, options } = rt.sentMessages[0]!;
		expect(message.customType).toBe("run-limit-overrun");
		expect(options).toEqual({ triggerTurn: true });
		// a second settle delivers nothing more
		await rt.emit("agent_settled", { aborted: true });
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		teardown();
	});

	it("tool execution time counts toward the limit, including shell waits", async () => {
		await setup({ runlimit: { maxrunMinutes: 1 } });
		await toolFor(61 * 60_000);
		// a hung tool is caught by the tick's open-span check; the second fire at +1min net
		// work also lands while the tool is still open
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		expect(rt.aborts).toHaveLength(2);
		teardown();
	});

	it("REGRESSION (2026-11-10 fund-trading-demo session): a bash tmux wait-for on a sub-agent does not count", async () => {
		// web_research returns instantly, but the model then blocks in bash:
		//   tmux -L pi-sub wait-for research-...-done  (timeout 1800)
		// That wait lasted 24m29s and fired a false 25min overrun.
		await setup({ runlimit: { maxrunMinutes: 1 } });
		await rt.emit("tool_execution_start", {
			toolCallId: "w",
			toolName: "bash",
			args: { command: 'tmux -L pi-sub wait-for research-abc-done 2>&1; echo "exit=$?"', timeout: 1800 },
		});
		vi.advanceTimersByTime(30 * 60_000); // 30min of sub-agent wait
		await rt.emit("tool_execution_end", { toolCallId: "w", result: {}, isError: false });
		expect(rt.sentMessages).toHaveLength(0);

		// a regular bash call afterwards still counts
		await toolFor(61 * 60_000);
		// hung-tool open span + event span both land: fires at 1min and 2min net work
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		teardown();
	});

	it("REGRESSION (real pi event order): agent_start -> message_start(user) -> tool_execution_start still fires", async () => {
		// pi emits agent_start BEFORE the user message_start that triggered it. The old code set
		// exchangeStartedAt on agent_start and immediately wiped it on message_start -> fuse never armed.
		await setup({ runlimit: { maxrunMinutes: 1 } });
		await rt.emit("agent_start", {});
		await rt.emit("message_start", {
			message: { role: "user", content: [{ type: "text", text: "please debug this" }] },
		});
		await toolFor(61 * 60_000);
		// fires at 1min and 2min net work (both during the still-open tool)
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		teardown();
	});

	it("a real user message resets the exchange; watchdog-steered runs keep accumulating", async () => {
		await setup({ runlimit: { maxrunMinutes: 1 } });
		await streamFor(61 * 60_000);
		await settle();
		expect(rt.sentMessages).toHaveLength(2); // fired twice (1min and 2min net work)

		// watchdog nudge: new agent run, but the "user" message is an automated injection
		await rt.emit("message_start", {
			message: { role: "user", content: [{ type: "text", text: "[Automated watchdog check] keep going" }] },
		});
		// fires spent this exchange
		await streamFor(61 * 60_000);
		await settle();
		expect(rt.sentMessages).toHaveLength(2);

		// a real user message resets everything
		await rt.emit("message_start", {
			message: { role: "user", content: [{ type: "text", text: "new question from me" }] },
		});
		await streamFor(30_000);
		await settle();
		expect(rt.sentMessages).toHaveLength(2); // still two; new exchange only 30s of work
		teardown();
	});

	it("stream time and tool time accumulate across the same exchange", async () => {
		await setup({ runlimit: { maxrunMinutes: 1 } });
		await streamFor(40 * 60_000);
		await toolFor(40 * 60_000);
		// 80min combined > 1min limit; fires at 1min and 2min net work
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		teardown();
	});

	it("short healthy work never fires and status shows live progress", async () => {
		await setup({ runlimit: { maxrunMinutes: 30 } });
		await streamFor(30_000);
		await toolFor(10_000);
		expect(rt.sentMessages).toHaveLength(0);
		expect(rt.statusBars.get("run-limit")).toContain("39s/30m");
		teardown();
	});
});
