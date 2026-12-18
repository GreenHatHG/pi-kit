import { describe, expect, it, vi } from "vitest";
import { delta, rt, settle, setup, streamFor, teardown } from "./helpers/runtime";

describe("run-limit stream counting semantics", () => {
	it("TTFT (wait before the first delta) does not count", async () => {
		await setup({ runlimit: { maxrunMinutes: 1 } });
		// 10 minutes of stall before the first delta, then a short burst
		vi.advanceTimersByTime(10 * 60_000);
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await streamFor(30_000);
		expect(rt.sentMessages).toHaveLength(0);
		// only the 30s of real generation counted, not the 10min TTFT
		expect(rt.statusBars.get("run-limit")).toContain("29s/1m");
		teardown();
	});

	it("a stream that goes silent (dead network) voids its pending time: no burn, no fire", async () => {
		await setup({ runlimit: { maxrunMinutes: 1 } });
		vi.advanceTimersByTime(1);
		await rt.emit("message_update", delta());
		// 20s of real generation, then silence. The fuse only counts confirmed work, and pending
		// (the silent gap) never fires it — so the effective total can reach the limit but the
		// abort must not fire while the gap is unknowable; past 60s the gap voids entirely.
		vi.advanceTimersByTime(20_000);
		await rt.emit("message_update", delta());
		vi.advanceTimersByTime(10 * 60_000); // gap way past the 60s stall threshold
		expect(rt.sentMessages).toHaveLength(0);
		expect(rt.aborts).toHaveLength(0);
		// the gap is still past the void threshold, so the fresh 20s contribute nothing either:
		// display shows only the committed 20s of real generation
		vi.advanceTimersByTime(20_000);
		await rt.emit("message_update", delta());
		expect(rt.statusBars.get("run-limit")).toContain("20s/1m");
		teardown();
	});

	it("pending stream time never fires the fuse: committed work under the limit stays silent", async () => {
		await setup({ runlimit: { maxrunMinutes: 1 } });
		vi.advanceTimersByTime(1);
		await rt.emit("message_update", delta());
		// 50s of real generation, then a healthy-looking gap that crosses the limit with pending
		vi.advanceTimersByTime(50_000);
		await rt.emit("message_update", delta());
		vi.advanceTimersByTime(30_000); // effective 80s > 60s, but only ~50s is confirmed
		expect(rt.sentMessages).toHaveLength(0);
		expect(rt.aborts).toHaveLength(0);
		// a delta confirming the gap commits it; the next 1s tick fires from confirmed work
		vi.advanceTimersByTime(1);
		await rt.emit("message_update", delta());
		vi.advanceTimersByTime(1_000);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		expect(rt.aborts).toHaveLength(1);
		teardown();
	});

	it("REGRESSION: a tool open across the watchdog nudge commits only its pre-freeze span", async () => {
		await setup({ runlimit: { maxrunMinutes: 1 } });
		await streamFor(30_000); // 30s real work
		await rt.emit("tool_execution_start", { toolCallId: "t", toolName: "bash", args: {} });
		vi.advanceTimersByTime(60_000); // 1min open before the nudge
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:nudge", content: "check", display: true },
		});
		vi.advanceTimersByTime(40 * 60_000); // frozen window, tool still open
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:continuation", content: "go", display: true },
		});
		await rt.emit("tool_execution_end", { toolCallId: "t", result: {}, isError: false });
		// confirmed = 30s stream + 60s pre-freeze tool span; the 40min frozen span is excluded
		expect(rt.statusBars.get("run-limit")).toContain("1m/1m");
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const m = Number((rt.sentMessages[0]!.message.content as string).match(/run for (\d+) minutes/)![1]);
		expect(m).toBe(1); // 90s confirmed, frozen 40min NOT included (would read 41m)
		teardown();
	});
});
