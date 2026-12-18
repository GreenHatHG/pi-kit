import { describe, expect, it, vi } from "vitest";
import { rt, settle, setup, teardown } from "./helpers/runtime";

describe("stuck thinking-loop breaker", () => {
	/** Emit the same sentence repeatedly as thinking deltas. */
	async function loopThinking(times: number, sentence = "actually let me reconsider the harness design here") {
		for (let i = 0; i < times; i++) {
			vi.advanceTimersByTime(500);
			await rt.emit("message_update", {
				type: "thinking_delta",
				assistantMessageEvent: { type: "thinking_delta", delta: `${sentence}. ` },
			});
		}
	}

	it("aborts and steers a checkpoint when one sentence repeats maxrep times", async () => {
		await setup({ runlimit: { maxrunMinutes: 30 } });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(6);
		expect(rt.aborts).toHaveLength(1);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const { message, options } = rt.sentMessages[0]!;
		expect(message.customType).toBe("run-limit-loop");
		expect(message.content).toContain("[Automated thinking-loop breaker");
		expect(options).toEqual({ triggerTurn: true });
		teardown();
	});

	it("fires at most once per exchange even if the retry loops again", async () => {
		await setup({ runlimit: { maxrunMinutes: 30 } });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(6);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		// a fresh message that loops again: latch holds
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(6);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		expect(rt.aborts).toHaveLength(1);
		teardown();
	});

	it("healthy varied thinking never fires", async () => {
		await setup({ runlimit: { maxrunMinutes: 30 } });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		for (let i = 0; i < 30; i++) {
			await rt.emit("message_update", {
				type: "thinking_delta",
				assistantMessageEvent: { type: "thinking_delta", delta: `step ${i}: read file ${i} and check line ${i}. ` },
			});
		}
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("piKit.runlimit zeros disable the loop breaker too", async () => {
		await setup({ runlimit: { maxrunMinutes: 0, maxrep: 0, maxcall: 0 } });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(10);
		expect(rt.aborts).toHaveLength(0);
		expect(rt.sentMessages).toHaveLength(0);
		teardown();
	});

	it("key:value enumerations do not count as loops (API-retry false positive)", async () => {
		await setup({ runlimit: { maxrunMinutes: 30 } });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		for (let i = 0; i < 20; i++) {
			await rt.emit("message_update", {
				type: "thinking_delta",
				assistantMessageEvent: { type: "thinking_delta", delta: `recruiting: true, post ${i} reviewed. ` },
			});
		}
		expect(rt.aborts).toHaveLength(0);
		teardown();
	});

	it("a real user message re-arms the loop breaker", async () => {
		await setup({ runlimit: { maxrunMinutes: 30 } });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(6);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		await rt.emit("message_start", {
			message: { role: "user", content: [{ type: "text", text: "try again please" }] },
		});
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		await loopThinking(6);
		await settle();
		expect(rt.sentMessages).toHaveLength(2);
		expect(rt.aborts).toHaveLength(2);
		teardown();
	});

	it("REGRESSION (2026-12-07 doubao-translate): repeated Chinese design paragraphs abort mid-stream", async () => {
		// The real incident: 97k chars of thinking, same sentences x33, user killed it manually
		// at ~40min. The breaker must catch a sentence repeated past the threshold.
		await setup({ runlimit: { maxrunMinutes: 30 } });
		await rt.emit("message_update", { type: "start", assistantMessageEvent: { type: "start" } });
		const sentence = "其实插件的隧道套接字就是插件自己的 tssh 隧道创建的那个套接字，所以请求会被捕获。";
		for (let i = 0; i < 8; i++) {
			vi.advanceTimersByTime(500);
			await rt.emit("message_update", {
				type: "thinking_delta",
				assistantMessageEvent: { type: "thinking_delta", delta: `${sentence}\n\n` },
			});
		}
		expect(rt.aborts).toHaveLength(1);
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		teardown();
	});
});
