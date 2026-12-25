/**
 * Tests for deliverable_append (session/append-tool.ts): registration gate (only with --pi-kit-artifact),
 * first-call-creates vs later-calls-append, and the result echo (appended size, file size, tail) that
 * lets the model spot a duplicated chunk after a retry.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { PANE_FLAGS } from "../src/core/pane";
import { artifactPath, setupAppendTool } from "../src/session/append-tool";
import { useArgv } from "./helpers/argv";

let dir: string;
let target: string;
let restoreArgv: (() => void) | undefined;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "apptool-"));
	target = join(dir, "result.md");
});

afterEach(() => {
	restoreArgv?.();
	restoreArgv = undefined;
	rmSync(dir, { recursive: true, force: true });
});

function useArtifact(value: string | undefined): void {
	restoreArgv?.();
	restoreArgv = useArgv(value === undefined ? [] : [`--${PANE_FLAGS.artifact}`, value]);
}

/** Mock pi: capture registerTool, return a runner for the registered tool's execute. */
function mockPi() {
	const tools = new Map<string, { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }>();
	const pi = {
		registerTool: (def: {
			name: string;
			execute: (id: string, params: Record<string, unknown>) => Promise<unknown>;
		}) => {
			tools.set(def.name, def);
		},
	} as unknown as ExtensionAPI;
	return {
		pi,
		call: (params: Record<string, unknown>) => tools.get("deliverable_append")?.execute("call_1", params),
		registered: () => tools.has("deliverable_append"),
	};
}

describe("artifactPath", () => {
	test("flag value read verbatim; unset or empty means no path", () => {
		useArtifact(target);
		expect(artifactPath()).toBe(target);
		useArtifact("   ");
		expect(artifactPath()).toBeUndefined();
		useArtifact(undefined);
		expect(artifactPath()).toBeUndefined();
	});
});

describe("setupAppendTool", () => {
	test("no --pi-kit-artifact: no tool registered", () => {
		useArtifact(undefined);
		const rt = mockPi();
		setupAppendTool(rt.pi);
		expect(rt.registered()).toBe(false);
	});

	test("first call creates the file, later calls append in order", async () => {
		useArtifact(target);
		const rt = mockPi();
		setupAppendTool(rt.pi);
		expect(rt.registered()).toBe(true);
		await rt.call({ content: "# Head\n" });
		expect(readFileSync(target, "utf8")).toBe("# Head\n");
		await rt.call({ content: "## Section 1\nbody" });
		expect(readFileSync(target, "utf8")).toBe("# Head\n## Section 1\nbody");
	});

	test("an empty existing file counts as not created: content is written, not double-appended", async () => {
		useArtifact(target);
		writeFileSync(target, "", "utf8");
		const rt = mockPi();
		setupAppendTool(rt.pi);
		await rt.call({ content: "first" });
		expect(readFileSync(target, "utf8")).toBe("first");
	});

	test("core target requires non-empty details first", async () => {
		restoreArgv?.();
		restoreArgv = useArgv([`--${PANE_FLAGS.pane}`, `--${PANE_FLAGS.artifact}`, target, `--${PANE_FLAGS.details}`]);
		const rt = mockPi();
		setupAppendTool(rt.pi);
		await expect(rt.call({ target: "core", content: "core" })).rejects.toThrow("requires a non-empty details.md first");
		await rt.call({ target: "details", content: "details" });
		await rt.call({ target: "core", content: "core" });
		expect(readFileSync(target, "utf8")).toBe("core");
	});

	test("details target is unavailable outside a verification pane", async () => {
		useArtifact(target);
		const rt = mockPi();
		setupAppendTool(rt.pi);
		await expect(rt.call({ target: "details", content: "details" })).rejects.toThrow(
			"only available for verification reports",
		);
	});

	test("the result echoes appended chars, file size, and the file tail", async () => {
		useArtifact(target);
		const rt = mockPi();
		setupAppendTool(rt.pi);
		await rt.call({ content: "one " });
		const r2 = (await rt.call({ content: "two" })) as { content: Array<{ text: string }> };
		const text = r2.content[0]!.text;
		expect(text).toContain("Appended 3 chars");
		expect(text).toContain("file now 7 chars");
		expect(text).toContain("two");
	});

	test("the tail echo flattens whitespace and truncates to the last chunk", async () => {
		useArtifact(target);
		const rt = mockPi();
		setupAppendTool(rt.pi);
		await rt.call({ content: `${"x".repeat(200)}\n` });
		const r = (await rt.call({ content: "END" })) as { content: Array<{ text: string }> };
		expect(r.content[0]!.text).toContain("x END");
	});

	test("creation result names the path so the model knows where the deliverable went", async () => {
		useArtifact(target);
		const rt = mockPi();
		setupAppendTool(rt.pi);
		const r = (await rt.call({ content: "hi" })) as { content: Array<{ text: string }> };
		expect(r.content[0]!.text).toContain(target);
	});
});
