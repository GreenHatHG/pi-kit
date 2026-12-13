import { describe, expect, test } from "vitest";
import { splitCommandSubstitutions } from "../src/substitution";

describe("splitCommandSubstitutions", () => {
	test("pulls `$(...)` out and leaves a marker that cannot be split on", () => {
		const { text, nested } = splitCommandSubstitutions('sed -n "$(grep -n x f.ts | cut -d: -f1)p" f.ts');
		expect(nested).toEqual(["grep -n x f.ts | cut -d: -f1"]);
		expect(text).not.toContain("|");
		expect(text).toContain('p" f.ts'); // the tail of the outer command survives intact
	});
	test("backticks are pulled out too, including inside double quotes", () => {
		expect(splitCommandSubstitutions("grep x `ls /tmp`").nested).toEqual(["ls /tmp"]);
		expect(splitCommandSubstitutions('echo "n: `ls | wc -l`"').nested).toEqual(["ls | wc -l"]);
	});
	test("a substitution inside single quotes is literal text, not code", () => {
		expect(splitCommandSubstitutions("rg '$(rm -rf /)' src/").nested).toEqual([]);
	});
});
