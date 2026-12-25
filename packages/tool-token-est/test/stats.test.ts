import { expect, test } from "vitest";
import { ESTIMATED_IMAGE_CHARS, formatChars, formatStatsLine, formatTokens, measureToolResult } from "../src/stats";

test("measureToolResult counts text characters", () => {
	const stats = measureToolResult({
		content: [
			{ type: "text", text: "hello" },
			{ type: "text", text: "world!" },
		],
	});
	expect(stats.textChars).toBe(11);
	// "hello" + "world!" -> 3 tokens under o200k_base
	expect(stats.tokens).toBe(3);
	expect(stats.imageCount).toBe(0);
});

test("measureToolResult counts images using Pi's image budget", () => {
	const stats = measureToolResult({
		content: [{ type: "text", text: "abcd" }, { type: "image" }],
	});
	expect(stats.textChars).toBe(4);
	expect(stats.imageCount).toBe(1);
	// "abcd" is 1 token; each image is charged 4800/4 = 1200 tokens
	expect(stats.tokens).toBe(1201);
	expect(ESTIMATED_IMAGE_CHARS).toBe(4800);
});

test("measureToolResult counts special token spellings as ordinary text", () => {
	const text = "before <|endoftext|> after";
	const stats = measureToolResult({ content: [{ type: "text", text }] });
	expect(stats.textChars).toBe(text.length);
	expect(stats.tokens).toBeGreaterThan(0);
});

test("measureToolResult tolerates missing content", () => {
	expect(measureToolResult(undefined)).toEqual({ textChars: 0, imageCount: 0, tokens: 0 });
	expect(measureToolResult({})).toEqual({ textChars: 0, imageCount: 0, tokens: 0 });
});

test("formatTokens abbreviates large counts", () => {
	expect(formatTokens(0)).toBe("0");
	expect(formatTokens(942)).toBe("942");
	expect(formatTokens(1000)).toBe("1k");
	expect(formatTokens(12_288)).toBe("12.3k");
	expect(formatTokens(123_456)).toBe("123k");
	expect(formatTokens(1_200_000)).toBe("1.2M");
});

test("formatChars groups thousands", () => {
	expect(formatChars(0)).toBe("0");
	expect(formatChars(49_152)).toBe("49,152");
});

test("formatStatsLine renders tokens, chars, encoding and images", () => {
	expect(formatStatsLine({ textChars: 49_152, imageCount: 0, tokens: 12_288 })).toBe(
		"~12.3k tokens · 49,152 chars · o200k_base",
	);
	expect(formatStatsLine({ textChars: 4, imageCount: 2, tokens: 2401 })).toBe(
		"~2.4k tokens · 4 chars · o200k_base · 2 images",
	);
});
