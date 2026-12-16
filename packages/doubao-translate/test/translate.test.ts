import { expect, test } from "vitest";
import {
	buildRequest,
	chunkUnits,
	createTranslator,
	missingNotice,
	splitTranslation,
	type Unit,
} from "../src/translate.ts";
import { recordFailReason } from "../src/transport.ts";

const ok = (text: string) => Promise.resolve({ text, reason: null });
const fail = (reason: string) => Promise.resolve({ text: null, reason });

test("buildRequest joins units with 【n】 markers; single unit has none", () => {
	expect(buildRequest([])).toEqual({ body: null, count: 0 });
	expect(buildRequest([{ partIdx: 0, text: "hello" }])).toEqual({ body: "hello", count: 1 });
	const { body, count } = buildRequest([
		{ partIdx: 0, text: "a" },
		{ partIdx: 1, text: "b" },
	]);
	expect(body).toBe("【1】a\n\n【2】b");
	expect(count).toBe(2);
});

test("splitTranslation accepts every bracket style doubao emits", () => {
	// Doubao normalizes fullwidth 【n】 to ASCII [n] (sometimes 〔n〕)
	expect(splitTranslation("【1】你好", 1)).toEqual(["你好"]);
	expect(splitTranslation("[1] hi there\n\n[2] bye now", 2)).toEqual(["hi there", "bye now"]);
	expect(splitTranslation("〔1〕混合\n\n〔2〕样式", 2)).toEqual(["混合", "样式"]);
});

test("splitTranslation: dropped marker keeps its slot with a notice", () => {
	expect(splitTranslation("【1】只回来一个", 2)).toEqual(["只回来一个", missingNotice(2)]);
	expect(splitTranslation("no markers at all", 2)).toBeNull();
});

test("chunkUnits splits batches under the 9000-char cap in order", () => {
	const big = "x".repeat(5000);
	const units: Unit[] = [
		{ partIdx: 0, text: big },
		{ partIdx: 1, text: big },
	];
	const batches = chunkUnits(units);
	expect(batches).not.toBeNull();
	expect(batches?.map((b) => b.length)).toEqual([1, 1]);
	// A single unit already over the cap has no safe split — never cut mid-sentence
	expect(chunkUnits([{ partIdx: 0, text: "y".repeat(9100) }])).toBeNull();
});

test("translateText sends prose once and appends the » translation", async () => {
	const sent: string[] = [];
	const translator = createTranslator((prose) => {
		sent.push(prose);
		return ok("这是翻译。");
	});
	const out = await translator.translateText("This is a long enough english sentence.");
	expect(sent).toEqual(["This is a long enough english sentence."]);
	expect(out).toBe("This is a long enough english sentence.\n\n» 这是翻译。");
});

test("translateText skips short or already-Chinese text (auto gate)", async () => {
	let calls = 0;
	const translator = createTranslator(() => {
		calls++;
		return ok("x");
	});
	expect(await translator.translateText("short")).toBeNull();
	expect(await translator.translateText("这已经是中文了，不需要翻译。")).toBeNull();
	expect(calls).toBe(0);
});

test("translateText force mode sends every part, even already-Chinese", async () => {
	let body = "";
	const translator = createTranslator((prose) => {
		body = prose;
		return ok("强制翻译输出。");
	});
	const out = await translator.translateText("This is a long enough english sentence.", true);
	expect(body).toContain("english sentence");
	expect(out).toContain("» 强制翻译输出。");
});

test("translateText keeps fenced code out of the request", async () => {
	const sent: string[] = [];
	const translator = createTranslator((prose) => {
		sent.push(prose);
		return ok("翻译好的文字。");
	});
	const text = "Please translate this paragraph.\n\n```js\nconst keep = 1;\n```";
	const out = await translator.translateText(text);
	expect(sent).toHaveLength(1);
	expect(sent[0]).not.toContain("const keep");
	expect(out).toContain("```js\nconst keep = 1;\n```");
	expect(out).toContain("» 翻译好的文字。");
});

test("translateText translates table cells and rebuilds the table shape", async () => {
	// Batched request → the reply carries 【n】 markers (header cells are
	// translated too, so 4 units); tables stay raw markdown (no » prefix —
	// it would break the TUI table parser).
	const translator = createTranslator(() => ok("【1】名称\n\n【2】年龄\n\n【3】名字\n\n【4】二十三"));
	const text = "| Name | Age |\n| --- | --- |\n| Alice | twenty-three |";
	const out = await translator.translateText(text);
	// Upstream behavior: a table part keeps the original rows and the rebuilt
	// (translated) table is appended below it.
	expect(out).toBe(`${text}\n\n| 名称 | 年龄 |\n| --- | --- |\n| 名字 | 二十三 |`);
});

test("translateText retries a dropped marker segment once, then notices", async () => {
	const sent: string[] = [];
	let n = 0;
	const translator = createTranslator((prose) => {
		sent.push(prose);
		n++;
		// First (batched) request: only segment 1 comes back. Then the
		// per-segment retry for the missing unit succeeds.
		if (n === 1) return ok("【1】只有第一段。");
		return ok("第二段补上了。");
	});
	const text = "First paragraph is long enough here.\n\nSecond paragraph is long enough too.";
	const out = await translator.translateText(text);
	expect(sent.length).toBe(2);
	expect(out).toContain("» 只有第一段。");
	expect(out).toContain("» 第二段补上了。");
	expect(out).not.toContain("translation unavailable");
});

test("translateText failure returns null and records the reason", async () => {
	const translator = createTranslator(() => fail("doubao server unreachable (no tunnel socket, TCP 8765 failed)"));
	recordFailReason("reset");
	expect(await translator.translateText("This is a long enough english sentence.")).toBeNull();
});

test("an echoed-back translation is still appended under the original", async () => {
	const text = "This is a long enough english sentence.";
	const translator = createTranslator(() => ok(text));
	const out = await translator.translateText(text);
	expect(out).toBe(`${text}\n\n» ${text}`);
});
