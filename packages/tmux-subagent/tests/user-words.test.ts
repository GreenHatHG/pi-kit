import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { collectUserWords } from "../src/tools/verification";

function ctxWithMessages(messages: Array<{ role: string; [key: string]: unknown }>): ExtensionContext {
	return {
		sessionManager: {
			getEntries: () => messages.map((m, i) => ({ type: "message", id: `e${i}`, message: m })),
		},
	} as unknown as ExtensionContext;
}

describe("collectUserWords", () => {
	it("takes the FIRST user prompts, not the last", () => {
		const ctx = ctxWithMessages([
			{ role: "user", content: "first prompt: build the panel" },
			{ role: "assistant", content: [] },
			{ role: "user", content: "second prompt: use tabs" },
			{ role: "user", content: "late nudge: hurry up" },
		]);
		const words = collectUserWords(ctx) ?? "";
		// Char budget, not message count: short prompts fit, so everything is kept — in order.
		expect(words).toBe("first prompt: build the panel\n---\nsecond prompt: use tabs\n---\nlate nudge: hurry up");
	});

	it("joins multiple user messages with a separator", () => {
		const ctx = ctxWithMessages([
			{ role: "user", content: "alpha" },
			{ role: "user", content: "beta" },
		]);
		expect(collectUserWords(ctx)).toBe("alpha\n---\nbeta");
	});

	it("skips non-user roles and empty text", () => {
		const ctx = ctxWithMessages([
			{ role: "bashExecution", command: "ls", output: "x" },
			{ role: "user", content: [{ type: "text", text: "  " }] },
			{ role: "user", content: "real ask" },
		]);
		expect(collectUserWords(ctx)).toBe("real ask");
	});

	it("truncates from the END of the joined text, keeping the head", () => {
		const long = "x".repeat(5000);
		const ctx = ctxWithMessages([{ role: "user", content: long }]);
		const words = collectUserWords(ctx) ?? "";
		expect(words.startsWith("x")).toBe(true);
		expect(words).toContain("[later user text truncated]");
		expect(words.length).toBeLessThan(5000);
	});

	it("fills the whole 4000-char budget with whole prompts, never cutting one mid-sentence", () => {
		// "a".repeat(2500) + separator + "b".repeat(2500) would exceed 4000, so the second stays out.
		const ctx = ctxWithMessages([
			{ role: "user", content: "a".repeat(2500) },
			{ role: "user", content: "b".repeat(2500) },
		]);
		const words = collectUserWords(ctx) ?? "";
		expect(words).toBe(`${"a".repeat(2500)}\n[later user text truncated]`);
	});

	it("slices a single oversized first prompt at the budget", () => {
		const ctx = ctxWithMessages([{ role: "user", content: "x".repeat(5000) }]);
		const words = collectUserWords(ctx) ?? "";
		expect(words.startsWith("x")).toBe(true);
		expect(words).toContain("[later user text truncated]");
		expect(words.length).toBeLessThan(5000);
	});

	it("keeps short prompts that together fit the budget, even more than five", () => {
		const ctx = ctxWithMessages([1, 2, 3, 4, 5, 6, 7].map((n) => ({ role: "user", content: `prompt ${n}` })));
		const words = collectUserWords(ctx) ?? "";
		for (const n of [1, 2, 3, 4, 5, 6, 7]) expect(words).toContain(`prompt ${n}`);
	});

	it("returns undefined when there is no user text", () => {
		expect(collectUserWords(ctxWithMessages([{ role: "assistant", content: [] }]))).toBeUndefined();
	});
});
