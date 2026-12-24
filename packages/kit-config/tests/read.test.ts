import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	agentDir,
	kitBool,
	kitInt,
	kitString,
	kitStringArray,
	piKitSection,
} from "../src/index";
import { useAgentDir } from "../src/testing";

let restore: (() => void) | undefined;

afterEach(() => {
	restore?.();
	restore = undefined;
});

describe("piKitSection", () => {
	it("returns the plugin subsection of the GLOBAL settings.json", () => {
		restore = useAgentDir({ runlimit: { maxrep: 3 }, other: { x: 1 } }).restore;
		expect(piKitSection("runlimit")).toEqual({ maxrep: 3 });
	});

	it("returns undefined for a missing section, malformed shapes, or a missing file", () => {
		restore = useAgentDir({}).restore;
		expect(piKitSection("runlimit")).toBeUndefined();
		writeFileSync(join(agentDir(), "settings.json"), JSON.stringify({ piKit: { runlimit: "x" } }));
		expect(piKitSection("runlimit")).toBeUndefined();
		writeFileSync(join(agentDir(), "settings.json"), JSON.stringify({ piKit: [] }));
		expect(piKitSection("runlimit")).toBeUndefined();
		writeFileSync(join(agentDir(), "settings.json"), "not json");
		expect(piKitSection("runlimit")).toBeUndefined();
		writeFileSync(join(agentDir(), "settings.json"), "\uFEFF{\"piKit\":{\"runlimit\":{\"a\":1}}}");
		expect(piKitSection("runlimit")).toEqual({ a: 1 });
	});
});

describe("field coercion", () => {
	it("keeps valid values", () => {
		const s = {
			on: true,
			off: false,
			n: 5,
			zero: 0,
			text: "hi",
			list: ["a", "b"],
		};
		expect(kitBool(s, "on", false)).toBe(true);
		expect(kitBool(s, "off", true)).toBe(false);
		expect(kitInt(s, "n", 1)).toBe(5);
		expect(kitInt(s, "zero", 1)).toBe(0);
		expect(kitString(s, "text", "d")).toBe("hi");
		expect(kitStringArray(s, "list", ["d"])).toEqual(["a", "b"]);
	});
	it("falls back per field on wrong types, out-of-range numbers, and empties", () => {
		const s = {
			b: "yes",
			n: -3,
			f: 1.5,
			text: "  ",
			list: ["a", 2],
			notArray: "x",
		};
		expect(kitBool(s, "b", true)).toBe(true);
		expect(kitBool(s, "missing", true)).toBe(true);
		expect(kitInt(s, "n", 6)).toBe(6);
		expect(kitInt(s, "f", 6)).toBe(1); // valid positive number: floored, like commit-guard's per-field coercion
		expect(kitInt(s, "missing", 6)).toBe(6);
		expect(kitString(s, "text", "d")).toBe("d");
		expect(kitStringArray(s, "list", ["d"])).toEqual(["d"]);
		expect(kitStringArray(s, "notArray", ["d"])).toEqual(["d"]);
	});
});
