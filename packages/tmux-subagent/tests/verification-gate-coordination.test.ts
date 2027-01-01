/**
 * Wiring tests for the verification gate: when the one settle message goes out, and what the
 * tool_call refusals answer. The incident behind the shape: five per-file "just changed" messages
 * queued behind one voided verdict and took over the conversation for 23 minutes, and two of them
 * started verification rounds on an unchanged tree.
 */

import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ROUND_LIMIT } from "../src/core/config";
import { PANE_FLAGS } from "../src/core/pane";
import { applyLedger, setupVerificationGate, type VerificationGate } from "../src/session/verification-gate";
import { type GateEnv, useGateEnv, writeGateConfig } from "./gate-env";
import { useArgv } from "./helpers/argv";

let env: GateEnv;

beforeEach(() => {
	env = useGateEnv();
});

afterEach(() => {
	env.restore();
});

/** Minimal pi mock: separate pi.on (lifecycle) and pi.events (bus) transports, like the real thing. */
function mockPi() {
	const lifecycle = new Map<string, ((...a: unknown[]) => unknown)[]>();
	const bus = new Map<string, ((...a: unknown[]) => unknown)[]>();
	const sent: { text: string; opts?: unknown }[] = [];
	const boundaries: ((...a: unknown[]) => unknown)[] = [];
	const warnings: string[] = [];
	const entries: unknown[] = [];
	const subscribe = (m: Map<string, ((...a: unknown[]) => unknown)[]>, ch: string, h: (...a: unknown[]) => unknown) => {
		const l = m.get(ch) ?? [];
		l.push(h);
		m.set(ch, l);
	};
	const fire = async (m: Map<string, ((...a: unknown[]) => unknown)[]>, ch: string, ...a: unknown[]) => {
		for (const h of m.get(ch) ?? []) await h(...a);
	};
	const pi = {
		on: (ch: string, h: (...a: unknown[]) => unknown) => {
			if (ch === "agent_before_settle") boundaries.push(h);
			else subscribe(lifecycle, ch, h);
		},
		events: {
			on: (ch: string, h: (...a: unknown[]) => unknown) => subscribe(bus, ch, h),
			emit: (ch: string, data: unknown) => {
				for (const h of bus.get(ch) ?? []) h(data);
			},
		},
		appendEntry: (type: string, data: unknown) => {
			entries.push({ type: "custom", customType: type, data });
		},
		sendUserMessage: (text: string, opts?: unknown) => {
			sent.push({ text, opts });
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		ui: {
			notify: (m: string, level?: string) => {
				if (level === "warning") warnings.push(m);
			},
		},
		isIdle: () => true,
		sessionManager: { getEntries: () => entries },
	} as unknown as ExtensionContext;
	return {
		pi,
		ctx,
		sent,
		warnings,
		entries,
		settle: async (aborted = false) => {
			let shouldContinue = false;
			let boundaryEntries: unknown[] = [];
			for (const handler of boundaries) {
				const result = (await handler(
					{ entries: boundaryEntries, continue: shouldContinue, outcome: aborted ? "aborted" : "completed" },
					ctx,
				)) as { entries?: unknown[]; continue?: boolean } | undefined;
				if (result?.entries) boundaryEntries = result.entries;
				if (result?.continue !== undefined) shouldContinue = result.continue;
			}
			if (shouldContinue) {
				for (const entry of boundaryEntries as { content?: string }[])
					if (entry.content) sent.push({ text: entry.content });
				return;
			}
			await fire(lifecycle, "agent_settled", { aborted }, ctx);
		},
		boundaryOnly: async () => {
			let result: unknown;
			for (const handler of boundaries)
				result = await handler({ entries: [], continue: false, outcome: "completed" }, ctx);
			const output = result as { entries?: { content?: string }[]; continue?: boolean } | undefined;
			for (const entry of output?.entries ?? []) if (entry.content) sent.push({ text: entry.content });
			return output;
		},
		start: () => fire(lifecycle, "session_start", {}, ctx),
		/** A saved transcript message: this is how the gate tracks the watchdog's check window. */
		messageStart: (customType: string) =>
			fire(bus, "message_start", { type: "message_start", message: { role: "custom", customType } }),
		input: (source: string) => fire(lifecycle, "input", { type: "input", source }, ctx),
		/** Fire the tool_call handlers and return the refusal, if any handler produced one. */
		async callTool(toolName: string, input: Record<string, unknown> = {}) {
			let out: { block?: boolean; reason?: string } | undefined;
			for (const h of lifecycle.get("tool_call") ?? []) {
				const r = (await h({ toolName, input }, ctx)) as { block?: boolean; reason?: string } | undefined;
				if (r) out = r;
			}
			return out;
		},
		/** One successful write tool result against a real temp file (mtime is stat'd for real). */
		async change(path?: string) {
			const p = path ?? join(env.dir, `changed-${Math.random().toString(36).slice(2)}.ts`);
			writeFileSync(p, "// touched");
			await fire(lifecycle, "tool_result", { toolName: "write", isError: false, input: { path: p } });
			return p;
		},
	};
}

/** Run one verifier round the way the tool does: register the artifact, then read the verdict. */
function round(gate: VerificationGate, verdict: "PASS" | "FAIL" | "PARTIAL", file?: string): void {
	const artifact = join(env.dir, `report-${Math.random().toString(36).slice(2)}.md`);
	if (file) writeFileSync(file, `// touched again ${Math.random()}`);
	gate.recordVerifierStarted(artifact);
	writeFileSync(`${artifact.slice(0, artifact.lastIndexOf("/") + 1)}details.md`, "check details\n");
	writeFileSync(artifact, `# report\n\nVERDICT: ${verdict}\n`);
	gate.recordVerdictFromReport();
}

describe("verification gate × watchdog check window", () => {
	test("done during a watchdog check turn is never refused (the deadlock fix)", async () => {
		const rt = mockPi();
		setupVerificationGate(rt.pi);
		await rt.change();
		rt.messageStart("pi-watchdog:nudge");
		expect(await rt.callTool("watchdog_decide", { decision: "done" })).toBeUndefined();
	});

	test("the check window closing re-arms the refusal in a normal turn", async () => {
		const rt = mockPi();
		setupVerificationGate(rt.pi);
		await rt.change();
		rt.messageStart("pi-watchdog:nudge");
		rt.messageStart("pi-watchdog:continuation");
		const refused = await rt.callTool("watchdog_decide", { decision: "done" });
		expect(refused?.block).toBe(true);
	});

	test("after the check-turn done passes, the settle message carries the demand", async () => {
		const rt = mockPi();
		setupVerificationGate(rt.pi);
		for (let i = 0; i < 3; i++) await rt.change();
		rt.messageStart("pi-watchdog:nudge");
		await rt.callTool("watchdog_decide", { decision: "done" });
		rt.messageStart("pi-watchdog:continuation");
		await rt.settle();
		expect(rt.sent).toHaveLength(1);
		expect(rt.sent[0]!.text).toContain("unverified");
	});
});

describe("verification gate × settle message", () => {
	test("exclude removes an existing /tmp scratch file and replays from the ledger", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		const file = await rt.change(join("/tmp", `verification-scratch-${Date.now()}.mjs`));
		const result = gate.exclude([file], "temporary reproduction script");
		expect(result).toEqual({ excluded: [file], skipped: [], rejected: [] });
		expect(gate.state.pending).toHaveLength(0);
		await rt.start();
		expect(gate.state.pending).toHaveLength(0);
	});

	test("exclude rejects an existing non-/tmp file", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		const file = await rt.change();
		const result = gate.exclude([file], "temporary test");
		expect(result.excluded).toEqual([]);
		expect(result.rejected[0]).toContain("outside /tmp");
		expect(gate.state.pending.map((c) => c.path)).toContain(file);
	});

	test("reconcile removes a missing untracked project scratch file", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		const file = join(process.cwd(), `.verification-moved-${Date.now()}.mjs`);
		applyLedger(gate.state, { kind: "change", path: file, mtime: 1 });
		gate.reconcile();
		expect(gate.state.pending).toHaveLength(0);
	});

	test("reconcile keeps a missing untracked file in another project pending", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		const otherProject = join(env.dir, "other-project");
		const file = join(otherProject, "scratch.mjs");
		mkdirSync(otherProject, { recursive: true });
		applyLedger(gate.state, { kind: "change", path: file, mtime: 1 });
		gate.reconcile();
		expect(gate.state.pending.map((c) => c.path)).toContain(file);
	});
	test("reconcile prunes missing /tmp and untracked project files", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		const tmpFile = await rt.change(join("/tmp", `verification-missing-${Date.now()}.mjs`));
		const projectFile = join(process.cwd(), `.verification-missing-${Date.now()}.mjs`);
		applyLedger(gate.state, { kind: "change", path: projectFile, mtime: 1 });
		unlinkSync(tmpFile);
		gate.reconcile();
		expect(gate.state.pending.map((c) => c.path)).not.toContain(projectFile);
		expect(gate.state.pending.map((c) => c.path)).not.toContain(tmpFile);
	});
	test("five edits produce ONE boundary message, not five", async () => {
		const rt = mockPi();
		setupVerificationGate(rt.pi);
		for (let i = 0; i < 5; i++) await rt.change();
		await rt.settle();
		expect(rt.sent).toHaveLength(1);
		expect(rt.sent[0]!.text).toContain("unverified");
		expect(rt.sent[0]!.text).toContain("Run the verification tool now");
	});

	test("automatic verifier completion is handed to the agent before final settle", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		for (let i = 0; i < 3; i++) await rt.change();
		await rt.settle();
		const artifact = join(env.dir, "auto-result.md");
		const details = join(env.dir, "details.md");
		const exitFile = join(env.dir, "auto-exit");
		writeFileSync(artifact, "VERDICT: PASS\n");
		writeFileSync(details, "details\n");
		writeFileSync(exitFile, "0\n");
		gate.recordVerifierStarted(artifact, exitFile, "verify-done", "tmux wait guidance");
		await rt.settle();
		expect(rt.sent.at(-1)?.text).toContain("Read and process");
		expect(gate.state.automatic?.phase).toBe("handoff");
		await rt.settle();
		expect(gate.state.automatic).toBeUndefined();
	});

	test("nonzero verifier exit cannot be reported as PASS", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		for (let i = 0; i < 3; i++) await rt.change();
		await rt.settle();
		const artifact = join(env.dir, "failed-exit-result.md");
		const details = join(env.dir, "failed-exit-details.md");
		const exitFile = join(env.dir, "failed-exit-code");
		writeFileSync(artifact, "VERDICT: PASS\n");
		writeFileSync(details, "details\n");
		writeFileSync(exitFile, "98\n");
		gate.recordVerifierStarted(artifact, exitFile, "verify-done", "tmux wait guidance");
		await rt.settle();
		expect(rt.sent.at(-1)?.text).toContain("status 98");
		expect(rt.sent.at(-1)?.text).toContain("do not claim verification passed");
		expect(gate.state.lastVerdict).toBeUndefined();
	});

	test("a human reply opens a new burst and the gate speaks again", async () => {
		const rt = mockPi();
		setupVerificationGate(rt.pi);
		await rt.change();
		await rt.settle();
		await rt.input("interactive");
		await rt.change();
		await rt.settle();
		expect(rt.sent).toHaveLength(2);
	});

	test("an unstarted automatic request reaches a bounded failure handoff", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		for (let i = 0; i < 3; i++) await rt.change();
		await rt.settle();
		for (let i = 0; i < 9; i++) await rt.settle();
		expect(rt.sent.at(-1)?.text).toContain("verification did not run");
		expect(gate.state.automatic).toBeUndefined();
	});

	test("a verified, untouched tree stays quiet", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		const file = await rt.change();
		round(gate, "PASS", file);
		await rt.settle();
		expect(rt.sent).toHaveLength(0);
	});

	test("a wait_user stop is not a completion: the gate stays silent until a real one", async () => {
		const rt = mockPi();
		setupVerificationGate(rt.pi);
		await rt.change();
		rt.pi.events.emit("watchdog:stopped", { reason: "ai-stop", decision: "wait_user", suspended: true });
		await rt.settle();
		expect(rt.sent).toHaveLength(0); // the model deliberately waited on the user; do not speak into the pause
		rt.pi.events.emit("watchdog:stopped", { reason: "ai-stop", decision: "done", suspended: false });
		await rt.settle();
		expect(rt.sent).toHaveLength(1);
	});

	test("an aborted settle is the user acting, not the model finishing: quiet", async () => {
		const rt = mockPi();
		setupVerificationGate(rt.pi);
		await rt.change();
		await rt.settle(true);
		expect(rt.sent).toHaveLength(0);
		await rt.settle(false);
		expect(rt.sent).toHaveLength(1);
	});

	test("an explicit enabled:false turns the messages off", async () => {
		writeGateConfig(env, { verificationEnabled: false });
		const rt = mockPi();
		setupVerificationGate(rt.pi);
		await rt.change();
		await rt.settle();
		expect(rt.sent).toHaveLength(0);
	});
});

describe("verification gate × refusals", () => {
	test("done is refused while unverified files exist, then allowed after a verdict", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		const file = await rt.change();
		const refused = await rt.callTool("watchdog_decide", { decision: "done" });
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain(file);

		round(gate, "PASS", file);
		expect(await rt.callTool("watchdog_decide", { decision: "done" })).toBeUndefined();
	});

	test("re-verifying an unchanged tree is refused instead of spawning a verifier", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		const file = await rt.change();
		round(gate, "PASS", file);
		const refused = await rt.callTool("verification");
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("No file changed");
	});

	test("after the last round both editing and verifying are refused, and the user is told once", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		const file = await rt.change();
		for (let i = 0; i < ROUND_LIMIT; i++) round(gate, "PASS", file);

		expect((await rt.callTool("edit", { path: file }))?.block).toBe(true);
		expect((await rt.callTool("write", { path: file }))?.block).toBe(true);
		expect((await rt.callTool("verification"))?.block).toBe(true);
		expect(rt.warnings).toHaveLength(1);

		// A human reply refills the budget: editing works again
		await rt.input("interactive");
		expect(await rt.callTool("edit", { path: file })).toBeUndefined();
	});

	test("when the budget is spent the wrap-up is allowed, but the user is told what stays unverified", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		const file = await rt.change();
		for (let i = 0; i < ROUND_LIMIT; i++) round(gate, "FAIL", file);

		expect(await rt.callTool("watchdog_decide", { decision: "done" })).toBeUndefined();
		expect(rt.warnings).toHaveLength(1);
		expect(rt.warnings[0]).toContain(file);
	});

	test("inside a sub-agent pane the gate keeps its hands off: a verifier's own edits are not its business", async () => {
		const restoreArgv = useArgv([`--${PANE_FLAGS.pane}`]);
		try {
			const rt = mockPi();
			const gate = setupVerificationGate(rt.pi);
			await rt.change();
			await rt.settle();
			expect(rt.sent).toHaveLength(0); // no message
			expect(await rt.callTool("watchdog_decide", { decision: "done" })).toBeUndefined(); // no refusal
			expect(gate.state.pending).toHaveLength(0); // and nothing recorded
		} finally {
			restoreArgv();
		}
	});

	test("replay is idempotent: a second session_start does not double the ledger", async () => {
		const rt = mockPi();
		const gate = setupVerificationGate(rt.pi);
		await rt.change();
		round(gate, "FAIL");

		await rt.start();
		expect(gate.state.roundsUsed).toBe(1);
		expect(gate.state.pending).toHaveLength(1);

		await rt.start();
		expect(gate.state.roundsUsed).toBe(1);
		expect(gate.state.pending).toHaveLength(1);
	});
});
