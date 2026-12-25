/**
 * Tests for the sub-agent write fence: exact-path allow, everything else blocked, and the
 * flag-gated registration (fence off without --pi-kit-artifact). Pure logic is tested directly; the
 * tool_call wiring uses the same mock shape as the verification-gate coordination tests.
 * The size gate (--pi-kit-chunk-chars) is tested here too: payload counting, cap parsing, over-cap
 * blocking, and gate-off behavior.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resolveDeliverableWriteChunkMaxChars } from "../src/core/config";
import { DEFAULT_CHUNK_CHARS, PANE_FLAGS, paneFlags } from "../src/core/pane";
import { chunkChars, pathIsAllowed, payloadChars, setupWriteFence } from "../src/session/write-fence";
import { useAgentDir } from "./helpers/agent-dir";
import { useArgv } from "./helpers/argv";

let dir: string;
let restoreArgv: (() => void) | undefined;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wfence-"));
});

let restoreAgentDir: (() => void) | undefined;

afterEach(() => {
	restoreAgentDir?.();
	restoreAgentDir = undefined;
	restoreArgv?.();
	restoreArgv = undefined;
	rmSync(dir, { recursive: true, force: true });
});

/** Stand in for the launcher: this process was started as a pane, with these flags. */
function usePane(opts: { artifact?: string; cap?: string } = {}): void {
	restoreArgv?.();
	const flags = [`--${PANE_FLAGS.pane}`];
	if (opts.artifact !== undefined) flags.push(`--${PANE_FLAGS.artifact}`, opts.artifact);
	if (opts.cap !== undefined) flags.push(`--${PANE_FLAGS.chunkChars}`, opts.cap);
	restoreArgv = useArgv(flags);
}

function useOperatorCap(value: string | undefined): void {
	restoreAgentDir = useAgentDir(value === undefined ? {} : { deliverableWriteChunkMaxChars: Number(value) }).restore;
}

const paths = {
	session: "s",
	done: "s-done",
	dir: "/tmp/x",
	briefPath: "",
	artifactPath: "/tmp/x/result.md",
	detailsPath: "/tmp/x/details.md",
	exitFile: "",
	logPath: "",
};

describe("pathIsAllowed", () => {
	test("exact absolute match passes", () => {
		const target = join(dir, "result.md");
		expect(pathIsAllowed(target, target)).toBe(true);
	});

	test("relative and non-normalized forms of the same file pass", () => {
		const target = `${dir}/result.md`;
		// resolve() folds ./ and ../, so a model writing ./result.md with the right cwd still passes.
		expect(pathIsAllowed(`${dir}/./result.md`, target)).toBe(true);
		expect(pathIsAllowed(`${dir}/sub/../result.md`, target)).toBe(true);
	});

	test("a different file in the same dir is blocked", () => {
		expect(pathIsAllowed(join(dir, "other.ts"), join(dir, "result.md"))).toBe(false);
	});

	test("a prefix-string path is not an escape hatch", () => {
		// The fence compares resolved paths, not string prefixes: ...result.md.bak must not pass.
		expect(pathIsAllowed(`${dir}/result.md.bak`, join(dir, "result.md"))).toBe(false);
	});

	test("missing/empty path is blocked", () => {
		expect(pathIsAllowed(undefined, "/tmp/x/result.md")).toBe(false);
		expect(pathIsAllowed("", "/tmp/x/result.md")).toBe(false);
		expect(pathIsAllowed("   ", "/tmp/x/result.md")).toBe(false);
	});
});

describe("payloadChars", () => {
	test("deliverable_append counts content, edit counts the sum of newTexts", () => {
		expect(payloadChars("deliverable_append", { content: "abcd" })).toBe(4);
		expect(payloadChars("deliverable_append", {})).toBe(0);
		expect(
			payloadChars("edit", {
				edits: [
					{ oldText: "a", newText: "xyz" },
					{ oldText: "b", newText: "uv" },
				],
			}),
		).toBe(5);
		// oldText is replaced text, not added payload: it must not count.
		expect(payloadChars("edit", { edits: [{ oldText: "long-old-text", newText: "x" }] })).toBe(1);
		expect(payloadChars("edit", {})).toBe(0);
	});
});

describe("chunkChars", () => {
	test("unset or invalid values mean the gate is off", () => {
		usePane();
		expect(chunkChars()).toBeUndefined();
		usePane({ cap: "abc" });
		expect(chunkChars()).toBeUndefined();
		usePane({ cap: "0" });
		expect(chunkChars()).toBeUndefined();
		usePane({ cap: "-5" });
		expect(chunkChars()).toBeUndefined();
	});

	test("positive integers parse", () => {
		usePane({ cap: "4000" });
		expect(chunkChars()).toBe(4000);
	});
});

/** Mock pi: capture the tool_call and context handlers the fence registers. */
function mockPi() {
	let handler: ((event: unknown) => unknown) | undefined;
	let contextHandler: ((event: unknown) => unknown) | undefined;
	const pi = {
		on: (event: string, h: unknown) => {
			if (event === "tool_call") handler = h as typeof handler;
			if (event === "context") contextHandler = h as typeof contextHandler;
		},
	} as unknown as ExtensionAPI;
	return {
		pi,
		call: (toolName: string, input: Record<string, unknown> = {}) => handler?.({ toolName, input }),
		sanitize: (messages: unknown[]) => {
			const event = { messages: structuredClone(messages) };
			contextHandler?.(event);
			return (event as { messages: unknown[] }).messages;
		},
	};
}

describe("setupWriteFence", () => {
	test("whitelisted path passes through, other paths get a block result with a reason", () => {
		const target = join(dir, "result.md");
		usePane({ artifact: target });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		expect(rt.call("edit", { path: target, edits: [{ oldText: "a", newText: "b" }] })).toBeUndefined();
		const blocked = rt.call("edit", { path: join(dir, "src/index.ts") }) as { block: boolean; reason: string };
		expect(blocked.block).toBe(true);
		expect(blocked.reason).toContain(target);
		expect(blocked.reason).toContain("fenced");
	});

	test("non-edit tools are untouched", () => {
		usePane({ artifact: join(dir, "result.md") });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		// bash must stay fully open (builds/tests write artifacts): the fence never sees it.
		expect(rt.call("bash", { command: "ls" })).toBeUndefined();
		expect(rt.call("read", { path: join(dir, "anything") })).toBeUndefined();
	});

	test("no --pi-kit-artifact: no handler registered, writes unrestricted", () => {
		usePane();
		const rt = mockPi();
		setupWriteFence(rt.pi);
		expect(rt.call("edit", { path: "/etc/passwd", edits: [{ oldText: "a", newText: "b" }] })).toBeUndefined();
	});

	test("a main session never takes the fence, even with a stray artifact flag", () => {
		restoreArgv?.();
		restoreArgv = useArgv([`--${PANE_FLAGS.artifact}`, join(dir, "result.md")]);
		const rt = mockPi();
		setupWriteFence(rt.pi);
		expect(rt.call("edit", { path: "/etc/passwd", edits: [{ oldText: "a", newText: "b" }] })).toBeUndefined();
	});
});

describe("paneFlags (launcher side)", () => {
	test("an operator-set cap is passed verbatim as a flag", () => {
		useOperatorCap("8000");
		const args = paneFlags(paths, { watchdog: true });
		const i = args.indexOf(`--${PANE_FLAGS.chunkChars}`);
		expect(args[i + 1]).toBe("8000");
	});

	test("an unset cap is omitted for the default single-call mode", () => {
		useOperatorCap(undefined);
		const args = paneFlags(paths, { watchdog: true });
		expect(args).not.toContain(`--${PANE_FLAGS.chunkChars}`);
	});

	test("chunked mode uses the safe fallback when no global cap is configured", () => {
		useOperatorCap(undefined);
		const args = paneFlags(paths, { watchdog: true, writeOptions: { writeMode: "chunked" } });
		const i = args.indexOf(`--${PANE_FLAGS.chunkChars}`);
		expect(args[i + 1]).toBe(String(DEFAULT_CHUNK_CHARS));
	});

	test("a missing or invalid setting resolves to no default cap", () => {
		useOperatorCap("0");
		expect(resolveDeliverableWriteChunkMaxChars()).toBeUndefined();
		useOperatorCap("invalid");
		expect(resolveDeliverableWriteChunkMaxChars()).toBeUndefined();
	});

	test("the pane identity flags are all present", () => {
		const args = paneFlags(paths, { watchdog: true });
		expect(args).toContain(`--${PANE_FLAGS.pane}`);
		expect(args).toContain(`--${PANE_FLAGS.watchdog}`);
		expect(args).toContain(`--${PANE_FLAGS.exitFile}`);
		expect(args).toContain(`--${PANE_FLAGS.done}`);
		expect(args).toContain(`--${PANE_FLAGS.debugLog}`);
	});

	test("no watchdog flag when the batch profile runs", () => {
		expect(paneFlags(paths, { watchdog: false })).not.toContain(`--${PANE_FLAGS.watchdog}`);
	});
});

describe("size gate", () => {
	test("an over-cap edit to the whitelisted path is blocked with the cap and the protocol named", () => {
		const target = join(dir, "result.md");
		usePane({ artifact: target, cap: "10" });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		const blocked = rt.call("edit", {
			path: target,
			edits: [{ oldText: "h", newText: "x".repeat(11) }],
		}) as { block: boolean; reason: string };
		expect(blocked.block).toBe(true);
		expect(blocked.reason).toContain("10");
		expect(blocked.reason).toContain("deliverable_append");
	});

	test("at-cap and under-cap pass; edit newTexts sum into the payload", () => {
		const target = join(dir, "result.md");
		usePane({ artifact: target, cap: "10" });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		expect(rt.call("deliverable_append", { content: "x".repeat(10) })).toBeUndefined();
		expect(
			rt.call("edit", {
				path: target,
				edits: [
					{ oldText: "h", newText: "x".repeat(5) },
					{ oldText: "i", newText: "y".repeat(5) },
				],
			}),
		).toBeUndefined();
	});

	test("an over-cap edit is blocked like an over-cap append", () => {
		const target = join(dir, "result.md");
		usePane({ artifact: target, cap: "10" });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		const blocked = rt.call("edit", {
			path: target,
			edits: [{ oldText: "h", newText: "x".repeat(11) }],
		}) as { block: boolean; reason: string };
		expect(blocked.block).toBe(true);
		expect(blocked.reason).toContain("edit");
	});

	test("deliverable_append is in-fence by design: never path-blocked, but over-cap is blocked", () => {
		const target = join(dir, "result.md");
		usePane({ artifact: target, cap: "10" });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		// No path parameter at all: still fine (the tool targets the whitelisted artifact itself).
		expect(rt.call("deliverable_append", { content: "x".repeat(10) })).toBeUndefined();
		const blocked = rt.call("deliverable_append", { content: "x".repeat(11) }) as {
			block: boolean;
			reason: string;
		};
		expect(blocked.block).toBe(true);
		expect(blocked.reason).toContain("10");
	});

	test("no cap flag: in-fence writes are uncapped (main-session behavior unchanged)", () => {
		usePane({ artifact: join(dir, "result.md") });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		expect(rt.call("deliverable_append", { content: "x".repeat(10_000) })).toBeUndefined();
	});
});

describe("history sanitizer (context hook)", () => {
	/** One assistant message carrying a single tool call, plus a paired result. */
	function historyWith(toolName: string, args: Record<string, unknown>, callId = "call_1") {
		return [
			{ role: "user", content: "write the doc", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: callId, name: toolName, arguments: args }],
				timestamp: 2,
			},
			{ role: "toolResult", toolCallId: callId, toolName, content: [], isError: true, timestamp: 3 },
		];
	}

	test("an oversized deliverable_append in history gets its content replaced, no path key added", () => {
		usePane({ artifact: join(dir, "result.md"), cap: "10" });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		const out = rt.sanitize(historyWith("deliverable_append", { content: "x".repeat(50) }));
		const call = (out[1] as { content: Array<{ arguments: Record<string, unknown> }> }).content[0]!;
		expect((call.arguments.content as string).length).toBeLessThan(100);
		expect(call.arguments.content).toContain("10");
		expect(call.arguments.path).toBeUndefined();
	});

	test("an oversized edit in history gets a small single-edit placeholder", () => {
		usePane({ artifact: join(dir, "result.md"), cap: "10" });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		const out = rt.sanitize(
			historyWith("edit", { path: join(dir, "result.md"), edits: [{ oldText: "a", newText: "x".repeat(50) }] }),
		);
		const call = (out[1] as { content: Array<{ arguments: Record<string, unknown> }> }).content[0]!;
		const edits = call.arguments.edits as Array<{ oldText: string; newText: string }>;
		expect(edits).toHaveLength(1);
		expect(edits[0]!.newText.length).toBeLessThan(100);
	});

	test("under-cap calls, other tools, and non-assistant messages pass untouched", () => {
		usePane({ artifact: join(dir, "result.md"), cap: "100" });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		const messages = [
			...historyWith("deliverable_append", { content: "small" }),
			...historyWith("bash", { command: "ls" }, "call_2"),
		];
		const out = rt.sanitize(messages);
		const appendCall = (out[1] as { content: Array<{ arguments: Record<string, unknown> }> }).content[0]!;
		expect(appendCall.arguments.content).toBe("small");
		const bashCall = (out[4] as { content: Array<{ arguments: Record<string, unknown> }> }).content[0]!;
		expect(bashCall.arguments.command).toBe("ls");
	});

	test("no cap flag: the sanitizer is inert even for huge payloads", () => {
		usePane({ artifact: join(dir, "result.md") });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		const out = rt.sanitize(historyWith("deliverable_append", { content: "x".repeat(10_000) }));
		const call = (out[1] as { content: Array<{ arguments: Record<string, unknown> }> }).content[0]!;
		expect(call.arguments.content).toBe("x".repeat(10_000));
	});

	test("tool-call ids survive so tool_use/tool_result pairing stays intact", () => {
		usePane({ artifact: join(dir, "result.md"), cap: "10" });
		const rt = mockPi();
		setupWriteFence(rt.pi);
		const out = rt.sanitize(historyWith("deliverable_append", { content: "x".repeat(50) }, "call_kept"));
		const call = (out[1] as { content: Array<{ id?: string }> }).content[0]!;
		expect(call.id).toBe("call_kept");
		expect((out[2] as { toolCallId: string }).toolCallId).toBe("call_kept");
	});
});
