/**
 * verification tool (main session, always registered): spawns the adversarial verifier sub-agent and
 * wires its report back into the gate ledger. Whether the model MUST call it is the gate's decision.
 */
import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { verificationMode } from "../modes/types";
import type { VerificationGate } from "../session/verification-gate";
import { showSubagentBrief, watchSubagentReply } from "../ui/subagent-entries";
import { type LaunchFn, renderResultWithOps, startedToolResult } from "./shared";

const VERDICT_POLL_MS = 5_000;
const VERDICT_POLL_LIMIT = 6 * 3600_000; // same cap as the reply watcher

const USER_WORDS_CHAR_LIMIT = 4000;
const USER_WORDS_SEPARATOR = "\n---\n";

/**
 * The brief must carry the user's own words: a paraphrase is how a wrong reading survived a full
 * verification round. Filled from the START of the session, because the opening prompts hold the task
 * while the tail is mid-session nudges. Role "user" rows are genuine human input (injected prompts use
 * role "custom", bash output role "bashExecution").
 */
export function collectUserWords(ctx: ExtensionContext): string | undefined {
	let texts: string[] = [];
	try {
		const entries = ctx.sessionManager.getEntries();
		texts = entries
			.filter((e) => e.type === "message")
			.map((e) => (e as { message?: { role?: string; content?: unknown } }).message)
			.filter((m) => m?.role === "user")
			.map((m) => m?.content)
			.map((content) =>
				typeof content === "string"
					? content
					: Array.isArray(content)
						? content
								.filter((b): b is { type: "text"; text: string } => (b as { type?: string })?.type === "text")
								.map((b) => b.text)
								.join("\n")
						: "",
			)
			.map((t) => t.trim())
			.filter((t) => t.length > 0);
	} catch {
		return undefined;
	}
	if (texts.length === 0) return undefined;
	// whole prompts only: a quote cut mid-sentence misleads the verifier the same way a paraphrase does
	const parts: string[] = [];
	let joined = "";
	for (const text of texts) {
		const candidate = parts.length === 0 ? text : joined + USER_WORDS_SEPARATOR + text;
		if (candidate.length > USER_WORDS_CHAR_LIMIT && parts.length > 0) break;
		parts.push(text);
		joined = candidate;
	}
	const overflow = joined.length > USER_WORDS_CHAR_LIMIT || parts.length < texts.length;
	if (joined.length > USER_WORDS_CHAR_LIMIT) joined = joined.slice(0, USER_WORDS_CHAR_LIMIT);
	if (overflow) joined = `${joined}\n[later user text truncated]`;
	return joined;
}
function watchVerifierVerdict(gate: VerificationGate, artifactPath: string, exitFile: string): void {
	const started = Date.now();
	const timer = setInterval(() => {
		// no exit file = the wrap-up has not run, so this report may still be rewritten after a watchdog
		// nudge: wait for the exit file, then read the verdict once
		if (!existsSync(exitFile)) {
			if (Date.now() - started <= VERDICT_POLL_LIMIT) return;
			clearInterval(timer);
			return;
		}
		// Exited: the report is final, record the verdict (or its absence — the pending set stays,
		// so the gate stays armed and nudges again if needed).
		gate.recordVerdictFromReport(artifactPath);
		clearInterval(timer);
	}, VERDICT_POLL_MS);
	timer.unref?.(); // bookkeeping only: must not keep the process alive
}

export function setupVerification(pi: ExtensionAPI, gate: VerificationGate, launch: LaunchFn): void {
	pi.registerTool({
		name: "verification",
		label: "Adversarial verification",
		description: [
			"Spawn an isolated adversarial verifier sub-agent that tries to break your just-finished implementation work:",
			"it runs builds, tests, linters, and hostile inputs, and returns a report ending with VERDICT: PASS, FAIL, or PARTIAL.",
			"Pass the original user task and the files changed. The full report is written to a system-generated path",
			"(/tmp/pi-sub-<session>/result.md), whose exact value is given in the tool response.",
			"Do not put the deliverable path in `question` — the brief the verifier receives already carries it",
			"If the report is missing or empty (the verifier died silently), read the flight recorder at /tmp/pi-sub-<session>/signals.log",
			"(signals/crashes/exit events, exact path given in the tool response) to find why the process died",
		].join(" "),
		promptSnippet:
			"spawn an adversarial verifier sub-agent to independently verify non-trivial implementation before reporting done",
		promptGuidelines: [
			"verification: after non-trivial implementation (3+ file edits, backend/API changes, infrastructure changes), spawn this before reporting completion — your own checks do not substitute for independent verification.",
			"verification: one user reply buys 3 rounds (edit -> verify -> edit -> verify -> edit -> verify). After the third round edits and rounds are refused: report to the user what is verified and what is not. A PASS lets you stop early, or use a remaining round on a real fix — never on polish.",
			"verification: a round on an unchanged tree is refused — a verdict for bytes nobody touched proves nothing. So is wrapping up while files are unverified.",
			"verification brief: it is a SPEC built from the user's words, never from the implementation's story — a verifier that only hears the code's own narrative confirms bugs as PASS. Structure it as: (1) Task = the user's original request quoted VERBATIM (ground truth; never paraphrase from your plan or diff), plus acceptance criteria as concrete testable user-visible behaviors with every ambiguous point resolved explicitly (\"under the target element X, NOT the clicked element Y\") and every guess marked `ASSUMPTION:`; (2) context = changed file paths + one-line map, how-to-verify commands/environment quirks, and out-of-scope notes. Never put expected values observed from running the implementation into the brief — expectations come only from the acceptance criteria.",
			'verification brief: if the user request still has unresolved ambiguity in position/ownership/which-element semantics ("where does it go", "whose data"), do NOT write the brief — settle it with the user (grill) first; a silent assumption here costs a full wasted verify round.',
		],
		parameters: Type.Object({
			action: Type.Optional(
				Type.Union([Type.Literal("verify"), Type.Literal("exclude")], {
					description: 'Use "verify" to start the verifier or "exclude" to mark /tmp scratch files out of scope.',
				}),
			),
			question: Type.Optional(
				Type.String({
					description:
						"For verify: the original task and concrete acceptance criteria. Required unless action is exclude.",
				}),
			),
			paths: Type.Optional(
				Type.Array(Type.String(), { description: "For exclude: changed scratch paths under /tmp." }),
			),
			reason: Type.Optional(
				Type.String({ description: "For exclude: why these files are throwaway scratch, not deliverables." }),
			),
			context: Type.Optional(
				Type.String({
					description:
						"For verify: changed files, approach, and caveats. Do not paste test results or claim things work.",
				}),
			),
			max_char: Type.Optional(
				Type.Integer({ minimum: 1, description: "Maximum characters per deliverable_append call." }),
			),
			write_mode: Type.Optional(
				Type.Union([Type.Literal("single"), Type.Literal("chunked")], {
					description: "Use one append by default; choose chunked to write in batches.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const action = params.action ?? "verify";
			if (action === "exclude") {
				const result = gate.exclude(params.paths ?? [], params.reason ?? "");
				const lines = [
					result.excluded.length > 0 ? `Excluded: ${result.excluded.join(", ")}` : "No files excluded.",
					...result.rejected.map((reason) => `Cannot exclude ${reason}`),
					...result.skipped.map((reason) => `Skipped ${reason}`),
				];
				return startedToolResult(lines.join("\n"));
			}
			if (!params.question?.trim())
				return startedToolResult('The "question" parameter is required when action is "verify".');
			// the tool_call brake blocks this first; repeated so the budget holds via any other entry point
			const refusal = gate.refusalToVerify();
			if (refusal) return startedToolResult(refusal);

			// the pending list is a fact, not the model's claim
			const pendingPaths = [...new Set(gate.state.pending.map((c) => c.path))];
			const context =
				pendingPaths.length > 0
					? `${params.context ? `${params.context}\n` : ""}Changed files: ${pendingPaths.join(", ")}`
					: params.context;
			// bash writes never reach the ledger: say so rather than let a PASS read as coverage
			const uncovered =
				pendingPaths.length === 0
					? "\n\n[verification] No write/edit was recorded in this burst, so this verdict cannot clear the gate. Changes made through bash are invisible to it."
					: "";
			const options = {
				...(params.max_char === undefined ? {} : { maxChar: params.max_char }),
				...(params.write_mode === undefined ? {} : { writeMode: params.write_mode }),
			};
			const r = await launch(
				params.question,
				context,
				undefined,
				ctx.sessionManager.getSessionId(),
				collectUserWords(ctx),
				options,
			);
			if (r.ok) {
				if (r.artifactPath && r.exitFile) {
					gate.recordVerifierStarted(r.artifactPath, r.exitFile, r.done, r.text);
					watchVerifierVerdict(gate, r.artifactPath, r.exitFile);
				}
				// Brief/reply go through appendEntry to the TUI only, not into the LLM context
				showSubagentBrief(pi, r, verificationMode.display);
				watchSubagentReply(pi, r, verificationMode.display);
			}
			return startedToolResult(`${r.text}${uncovered}`, r.ops);
		},
		renderResult(result, _options, theme, _context) {
			return renderResultWithOps(result, "Verifier started (copy into any terminal to watch):", theme);
		},
	});
}
