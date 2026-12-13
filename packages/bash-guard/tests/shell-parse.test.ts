import { describe, expect, test } from "vitest";
import { tokenizeSegment } from "../src/shell-parse";

describe("tokenizeSegment", () => {
	test("Split on whitespace, keep quoted content with spaces", () => {
		expect(tokenizeSegment('find "/Users/tester/My Dir" -name x')).toEqual([
			"find",
			"/Users/tester/My Dir",
			"-name",
			"x",
		]);
	});

	test("Single quotes keep their content literal", () => {
		expect(tokenizeSegment("rg '$HOME' -g '*.ts'")).toEqual(["rg", "$HOME", "-g", "*.ts"]);
	});
});
