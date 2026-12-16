import { expect, test } from "vitest";
import { stripAnsi, summarize, tail } from "../src/summarize";

const UPDATE_OK = "Indexed: 2 new, 1 updated, 3 unchanged, 0 removed";
const EMBED_OK = "✓ Embedded 2/2 chunks in 0.4s";

test("summarize parses counts and filters zeros", () => {
	expect(summarize(`${UPDATE_OK}\n${EMBED_OK}`)).toBe("Files: 2 new, 1 updated · Vectors: 2 added");
});

test("summarize reports no changes and up to date", () => {
	expect(summarize("Indexed: 0 new, 0 updated, 3 unchanged, 0 removed\n✓ Embedded 0/0 chunks")).toBe(
		"Files: no changes · Vectors: up to date",
	);
});

test("summarize reports failed embeds", () => {
	expect(summarize(`${UPDATE_OK}\n✓ Embedded 2/5 chunks`)).toBe("Files: 2 new, 1 updated · Vectors: 2 added, 3 failed");
});

test("summarize falls back to up-to-date when embed line is missing", () => {
	expect(summarize(UPDATE_OK)).toBe("Files: 2 new, 1 updated · Vectors: up to date");
});

test("summarize returns done when nothing matches", () => {
	expect(summarize("")).toBe("done");
});

test("summarize strips ANSI colors before matching", () => {
	expect(summarize(`\x1b[32mIndexed:\x1b[0m 2 new, 1 updated, 3 unchanged, 0 removed\n${EMBED_OK}`)).toBe(
		"Files: 2 new, 1 updated · Vectors: 2 added",
	);
});

test("stripAnsi keeps plain text intact", () => {
	expect(stripAnsi("hello world")).toBe("hello world");
});

test("tail keeps short strings whole and marks long ones", () => {
	expect(tail("abc")).toBe("abc");
	expect(tail("abcdef", 4)).toBe("…cdef");
});
