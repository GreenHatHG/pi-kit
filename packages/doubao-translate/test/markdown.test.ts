import { expect, test } from "vitest";
import {
	keepListsApart,
	mostlyCJK,
	quotePrefix,
	reassemble,
	rebuildTable,
	SEP,
	splitCode,
	splitTableRow,
} from "../src/markdown.ts";

test("mostlyCJK: ratio rule and the 8-char run rule", () => {
	expect(mostlyCJK("这是一段完整的中文句子")).toBe(true);
	// ASCII-diluted Chinese: ratio below 0.3, but one run of >= 8 CJK chars
	expect(mostlyCJK("/Users/jooooody/Projects/这是一个很长的中文路径名/component.tsx")).toBe(true);
	expect(mostlyCJK("English prose that only mentions 前端 once")).toBe(false);
	expect(mostlyCJK("plain english text")).toBe(false);
});

test("splitCode pulls fenced blocks out and keeps prose parts", () => {
	const text = "before\n\n```js\nconst a = 1;\n```\n\nafter";
	const { parts, blocks, tables } = splitCode(text);
	expect(blocks).toEqual(["```js\nconst a = 1;\n```"]);
	expect(parts.map((p) => p.trim())).toEqual(["before", "after"]);
	expect(tables).toEqual([false, false]);
});

test("splitCode marks table regions so cells translate individually", () => {
	const text = "| Name | Age |\n| --- | --- |\n| Alice | 30 |";
	const { tables, parts } = splitCode(text);
	expect(tables).toEqual([true]);
	expect(parts).toEqual([text]);
});

test("splitTableRow splits on unescaped pipes and keeps shape", () => {
	expect(splitTableRow("| a | b |")).toEqual({ leading: true, trailing: true, cells: ["a", "b"] });
	expect(splitTableRow("a | b\\| c")).toEqual({ leading: false, trailing: false, cells: ["a", "b\\| c"] });
});

test("rebuildTable replaces only cell text, alignment row byte-identical", () => {
	const block = "| Name | Age |\n| --- | --- |\n| A | B |";
	const trans = new Map([
		["2:0", "阿丽 | 加"],
		["2:1", "30"],
	]);
	const out = rebuildTable(block, trans);
	expect(out).toBe("| Name | Age |\n| --- | --- |\n| 阿丽 \\| 加 | 30 |");
});

test("quotePrefix puts » after markdown markers, skips hr lines", () => {
	expect(quotePrefix("## Heading\ntext")).toBe("## » Heading\n» text");
	expect(quotePrefix("- item")).toBe("- » item");
	expect(quotePrefix("1. first")).toBe("1. » first");
	expect(quotePrefix("---")).toBe("---");
	expect(quotePrefix("")).toBe("");
});

test("reassemble restores fences untouched and appends » translation after prose", () => {
	const text = "Hello world sentence.\n\n```js\nkeep();\n```";
	const blocks = ["```js\nkeep();\n```"];
	const byPart = new Map([[0, "你好世界句子。"]]);
	const out = reassemble(text, blocks, byPart);
	expect(out).toBe("Hello world sentence.\n\n» 你好世界句子。\n\n```js\nkeep();\n```");
});

test("reassemble keeps a blank line between translation and a following fence", () => {
	const text = "Some longer english text here.\n\n```\ncode\n```\n";
	const out = reassemble(text, ["```\ncode\n```"], new Map([[0, "这里是较长的英文文本。"]]));
	expect(out).toBe(`Some longer english text here.\n\n» 这里是较长的英文文本。\n\n\`\`\`\ncode\n\`\`\`\n`);
});

test("keepListsApart switches the delimiter so a translated list starts fresh", () => {
	const before = "intro:\n\n1. one\n2. two";
	const block = "1. 第一\n2. 第二";
	// Same marker shape would merge into the original list (1, 2 → 3, 4)
	expect(keepListsApart(block, before)).toBe("1) 第一\n2) 第二");
	// A different context (no list before) keeps the block as-is
	expect(keepListsApart(block, "plain text")).toBe(block);
});

test("SEP is plain text glyphs that cannot collide with a markdown hr", () => {
	expect(SEP).toMatch(/^»+$/);
	expect(SEP).not.toMatch(/^-{3,}$/);
});
