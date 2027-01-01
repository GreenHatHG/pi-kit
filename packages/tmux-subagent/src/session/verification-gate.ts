/**
 * Verification gate (main session only). Verdicts are parsed from the verifier's report file and
 * changes come from successful write/edit results — never from the model's own summary.
 *
 * A burst, not a nag: one human reply buys ROUND_LIMIT rounds, then edits and further rounds are
 * refused until the human speaks again. Enforcement is a refusal at the tool_call (always true when
 * read, cannot pile up) plus at most one settle message built from live state.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isEditToolResult, isWriteToolResult } from "@earendil-works/pi-coding-agent";
import {
	CONTINUATION_MESSAGE_TYPE,
	DECISION_MESSAGE_TYPE,
	FOLD_MESSAGE_TYPE,
	STOP_MESSAGE_TYPE,
	WATCHDOG_STOPPED_EVENT,
	type WatchdogStoppedPayload,
} from "pi-kit-contracts";
import { FAIL_SOFT_LIMIT, ROUND_LIMIT, resolveVerification, type VerificationSettings } from "../core/config";
import { resolveProcessRole } from "../core/pane";
import { onEvent } from "../registry";

/** The ledger lives in session entries, so /reload and resume keep the round budget. */
const ENTRY_TYPE = "verification-gate";

/** Every injected message starts with this, so the transcript shows its source. */
const GATE_PREFIX = "[verification gate]";
const SCRATCH_GUIDANCE =
	' Throwaway scratch files under /tmp may use action "exclude"; exclusion does not delete files. Do not exclude project deliverables or user-requested outputs.';

export type Verdict = "PASS" | "FAIL" | "PARTIAL";

/** A pending change: path + the mtime observed when the write/edit succeeded. */
interface PendingChange {
	path: string;
	mtime: number;
}

/** One line in the gate's ledger, persisted as a custom entry. */
type LedgerEntry =
	| { kind: "change"; path: string; mtime: number }
	| { kind: "exclude"; path: string; reason: string }
	| { kind: "prune"; path: string; reason: string }
	| { kind: "auto-request"; prompt: string }
	| { kind: "auto-start"; artifactPath: string; exitFile: string; done: string; guidance: string }
	| { kind: "auto-reminder" }
	| { kind: "auto-handoff" }
	| { kind: "auto-clear" }
	| { kind: "verifier"; artifactPath: string }
	| { kind: "verdict"; verdict: Verdict; artifactPath: string; paths: string[] }
	/** Real human input: a new burst with a fresh round budget. */
	| { kind: "burst" }
	/** The one settle message was sent for this burst. */
	| { kind: "nudge" }
	/** The user was warned that this burst spent its rounds. */
	| { kind: "limit-warn" };

/** Burst state, derived from the ledger; never stored. */
type Ticket = "none" | "dirty" | "stale" | "checked";

export interface GateState {
	burst: number;
	roundsUsed: number;
	/** Changes not yet covered by a verdict. */
	pending: PendingChange[];
	/** The verifier run in flight ("" = none). */
	verifierArtifactPath: string;
	verifierSnapshot: PendingChange[];
	/** Automatic verification follow-through, separate from verdict bookkeeping. */
	automatic:
		| {
				phase: "requested" | "running" | "handoff";
				prompt?: string;
				artifactPath?: string;
				exitFile?: string;
				done?: string;
				guidance?: string;
				reminders: number;
		  }
		| undefined;
	lastVerdict?: { verdict: Verdict; paths: string[]; artifactPath: string } | undefined;
	nudgedBurst: number;
	warnedBurst: number;
	/** Consecutive FAIL rounds: PASS resets, PARTIAL neither adds nor resets. */
	failStreak: number;
}

function emptyState(): GateState {
	return {
		burst: 1,
		roundsUsed: 0,
		pending: [],
		verifierArtifactPath: "",
		verifierSnapshot: [],
		automatic: undefined,
		lastVerdict: undefined,
		nudgedBurst: 0,
		warnedBurst: 0,
		failStreak: 0,
	};
}

/** Test-only: a fresh ledger state. */
export function emptyStateForTest(): GateState {
	return emptyState();
}

function resetState(s: GateState): void {
	Object.assign(s, emptyState());
}

/** Apply one ledger line to state. Exported for tests; replay uses it too. */
export function applyLedger(s: GateState, entry: LedgerEntry): void {
	if (entry.kind === "change") {
		s.pending.push({ path: entry.path, mtime: entry.mtime });
	} else if (entry.kind === "exclude" || entry.kind === "prune") {
		s.pending = s.pending.filter((c) => c.path !== entry.path);
	} else if (entry.kind === "verifier") {
		s.roundsUsed += 1;
		s.verifierArtifactPath = entry.artifactPath;
		s.verifierSnapshot = s.pending.map((c) => ({ ...c }));
	} else if (entry.kind === "auto-request") {
		s.automatic = { phase: "requested", prompt: entry.prompt, reminders: 0 };
	} else if (entry.kind === "auto-start") {
		s.automatic = {
			phase: "running",
			artifactPath: entry.artifactPath,
			exitFile: entry.exitFile,
			done: entry.done,
			guidance: entry.guidance,
			reminders: 0,
		};
	} else if (entry.kind === "auto-reminder") {
		if (s.automatic) s.automatic.reminders += 1;
	} else if (entry.kind === "auto-handoff") {
		if (s.automatic) s.automatic.phase = "handoff";
	} else if (entry.kind === "auto-clear") {
		s.automatic = undefined;
	} else if (entry.kind === "verdict") {
		// old entries carry no path list: fall back to what the verifier saw
		const covered = entry.paths ?? s.verifierSnapshot.map((c) => c.path);
		if (entry.verdict === "PASS" || entry.verdict === "PARTIAL") {
			const seen = new Set(s.verifierSnapshot.map((c) => `${c.path}:${c.mtime}`));
			s.pending = s.pending.filter((c) => !seen.has(`${c.path}:${c.mtime}`));
		}
		s.lastVerdict = { verdict: entry.verdict, paths: covered, artifactPath: entry.artifactPath };
		// Only FAIL grows the streak: PARTIAL is neither progress nor a failed round
		if (entry.verdict === "FAIL") s.failStreak += 1;
		else if (entry.verdict === "PASS") s.failStreak = 0;
		s.verifierArtifactPath = "";
		s.verifierSnapshot = [];
	} else if (entry.kind === "burst") {
		// A human reply is a new budget. The loop may start over on purpose.
		s.burst += 1;
		s.roundsUsed = 0;
		s.failStreak = 0;
	} else if (entry.kind === "nudge") {
		s.nudgedBurst = s.burst;
	} else {
		s.warnedBurst = s.burst;
	}
}

/** The state of the current change set: nothing, unverified, verified-then-edited, or verified. */
export function ticketOf(s: GateState): Ticket {
	if (s.pending.length === 0) return s.lastVerdict ? "checked" : "none";
	return s.lastVerdict ? "stale" : "dirty";
}

/** The non-trivial threshold counts files, not writes. */
export function distinctPaths(pending: PendingChange[]): string[] {
	return [...new Set(pending.map((c) => c.path))];
}

const TMP_ROOT = resolve("/tmp");

function isUnderRoot(filePath: string, root: string): boolean {
	const rel = relative(root, filePath);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** undefined means the path is not inside a Git worktree. */
function isTracked(filePath: string): boolean | undefined {
	const directory = dirname(filePath);
	let root: string;
	try {
		root = execFileSync("git", ["-C", directory, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
	} catch {
		return undefined;
	}
	const repoRelative = relative(root, filePath);
	if (!repoRelative || repoRelative.startsWith("..")) return undefined;
	try {
		execFileSync("git", ["-C", root, "ls-files", "--error-unmatch", "--", repoRelative], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function missingPathCanBePruned(filePath: string, projectRoot: string): boolean {
	return isUnderRoot(filePath, TMP_ROOT) || (isUnderRoot(filePath, projectRoot) && isTracked(filePath) === false);
}

function currentProjectRoot(): string {
	try {
		const root = execFileSync("git", ["-C", process.cwd(), "rev-parse", "--show-toplevel"], {
			encoding: "utf8",
		}).trim();
		return root ? resolve(root) : resolve(process.cwd());
	} catch {
		return resolve(process.cwd());
	}
}

/** Last `VERDICT: X` line wins. */
export function parseVerdict(report: string): Verdict | undefined {
	const matches = [...report.matchAll(/^VERDICT:\s*(PASS|FAIL|PARTIAL)\s*$/gm)];
	const last = matches.at(-1);
	return last?.[1] as Verdict | undefined;
}

function triageNote(streak: number): string {
	return `The last ${streak} rounds came back FAIL. Triage before fixing again: does each remaining failure break the original task, or is it an observation you can record and leave? Fix only the first kind.`;
}

/** Pure, so the tool entry and the tool_call brake give the same answer. */
export function refuseVerification(s: GateState, cfg: VerificationSettings): string | undefined {
	if (s.roundsUsed >= ROUND_LIMIT) {
		const last = s.lastVerdict ? ` (last verdict: ${s.lastVerdict.verdict})` : "";
		return `${GATE_PREFIX} This burst already used its ${ROUND_LIMIT} verification rounds${last}. Stop: report to the user what is verified and what is not, and ask how to proceed. A reply from the user opens a new burst.`;
	}
	if (cfg.enabled && s.pending.length === 0 && s.lastVerdict) {
		return `${GATE_PREFIX} No file changed since verdict ${s.lastVerdict.verdict} (${s.lastVerdict.artifactPath}). Another round would inspect the same bytes and prove nothing new — report instead.`;
	}
	return undefined;
}

export function refuseEdit(s: GateState, cfg: VerificationSettings): string | undefined {
	if (!cfg.enabled || s.roundsUsed < ROUND_LIMIT) return undefined;
	return `${GATE_PREFIX} This burst used its ${ROUND_LIMIT} verification rounds, so editing stops here: another edit would be work nobody can check. Report to the user what is verified and what still is not. A reply from the user opens a new burst.`;
}

export function refuseDone(s: GateState, cfg: VerificationSettings): string | undefined {
	if (!cfg.enabled) return undefined;
	// done stays allowed once the rounds are spent: the pen and the rounds are already refused, so
	// refusing the wrap-up too would wedge the session. The user sees the unverified list instead.
	if (s.roundsUsed >= ROUND_LIMIT) return undefined;
	const paths = distinctPaths(s.pending);
	if (paths.length === 0 || paths.length < cfg.minChangedFiles) return undefined;
	return `${GATE_PREFIX} ${paths.length} file(s) changed and nothing verified them: ${paths.join(", ")}. Run the verification tool now (round ${s.roundsUsed + 1} of ${ROUND_LIMIT}), then wrap up.`;
}

export interface VerificationGate {
	readonly state: GateState;
	/** Reconcile missing files without touching the filesystem. */
	reconcile(): void;
	/** Mark known /tmp scratch files excluded without deleting or moving them. */
	exclude(paths: string[], reason: string): { excluded: string[]; skipped: string[]; rejected: string[] };
	refusalToVerify(): string | undefined;
	recordVerifierStarted(artifactPath: string, exitFile?: string, done?: string, guidance?: string): void;
	/** Undefined when nothing is running, the report is missing, the round covered no file, or no verdict line yet. `expectedArtifactPath` records only if that verifier is still the running one. */
	recordVerdictFromReport(expectedArtifactPath?: string): Verdict | undefined;
}

/**
 * Always registered, so off→on needs no restart: `enabled` is read at decision time. A no-op inside
 * a sub-agent pane, because a verifier's own edits must not land in the main session's ledger.
 */
export function setupVerificationGate(pi: ExtensionAPI): VerificationGate {
	const state = emptyState();
	const isMain = resolveProcessRole().kind === "main";

	// runtime only, never in the ledger. The watchdog's check window is tracked from public transcript
	// artifacts (same source run-limit freezes on), so there is no state handshake and no
	// registration-order dependency. A check turn blocks every tool except watchdog_decide, so a "run
	// verification" demand there is unsatisfiable (done × verification deadlock): let done pass and
	// re-deliver the demand in the post-stop settle, where tools work again.
	let checkWindowOpen = false;
	// A wait_user stop is the model deliberately waiting on the user: not a completion, so the gate
	// must not speak into that pause. Consumed by the next settle.
	let waitUserStop = false;
	let projectRoot = currentProjectRoot();

	function record(entry: LedgerEntry): void {
		pi.appendEntry(ENTRY_TYPE, entry);
		applyLedger(state, entry);
	}

	function replay(ctx: ExtensionContext): void {
		// reset first: a second session_start must not double every counter
		resetState(state);
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === ENTRY_TYPE) {
				applyLedger(state, entry.data as LedgerEntry);
			}
		}
	}

	function reconcile(): void {
		for (const path of distinctPaths(state.pending)) {
			if (!existsSync(path) && missingPathCanBePruned(path, projectRoot)) {
				record({
					kind: "prune",
					path,
					reason: isUnderRoot(path, TMP_ROOT) ? "Missing /tmp scratch file" : "Missing untracked file",
				});
			}
		}
	}

	function exclude(paths: string[], reason: string): { excluded: string[]; skipped: string[]; rejected: string[] } {
		reconcile();
		const excluded: string[] = [];
		const skipped: string[] = [];
		const rejected: string[] = [];
		const cleanReason = reason.trim();
		for (const rawPath of [...new Set(paths)]) {
			const filePath = resolve(rawPath);
			if (!state.pending.some((c) => c.path === filePath)) {
				skipped.push(`${filePath}: not in the pending verification list`);
				continue;
			}
			if (!cleanReason) {
				rejected.push(`${filePath}: a reason is required`);
				continue;
			}
			if (!isUnderRoot(filePath, TMP_ROOT)) {
				if (existsSync(filePath)) {
					rejected.push(`${filePath}: outside /tmp; keep it as a deliverable or move the temporary file to /tmp first`);
					continue;
				}
				if (isTracked(filePath) === false) {
					record({ kind: "exclude", path: filePath, reason: cleanReason });
					excluded.push(filePath);
					continue;
				}
				rejected.push(`${filePath}: missing project files must be untracked before exclusion`);
				continue;
			}
			record({ kind: "exclude", path: filePath, reason: cleanReason });
			excluded.push(filePath);
		}
		return { excluded, skipped, rejected };
	}

	function scratchHint(message: string): string {
		return `${message}${SCRATCH_GUIDANCE}`;
	}

	function injectScratchRule(event: unknown): void {
		const e = event as { systemPromptOptions?: { sections?: Record<string, string> } };
		if (!e.systemPromptOptions) return;
		e.systemPromptOptions.sections ??= {};
		e.systemPromptOptions.sections.verification_scratch =
			"Use /tmp for temporary test scripts, reproduction scripts, logs, and generated results. Do not create temporary files in a project directory. If you create one there by mistake, move it to /tmp or keep it as a deliverable.";
	}

	pi.on("before_agent_start", injectScratchRule);

	// only successful write/edit results count: a blocked or failed call changed nothing
	if (isMain) {
		onEvent(
			pi,
			"tool_result",
			{
				where: "session/verification-gate.ts:change recorder",
				note: "Record successful write/edit results as pending changes (facts, never tool_call intents)",
			},
			(event: unknown) => {
				const e = event as { isError?: boolean; input?: Record<string, unknown> };
				if (e.isError) return;
				if (!isEditToolResult(event as never) && !isWriteToolResult(event as never)) return;
				const path = e.input?.path;
				if (typeof path !== "string" || !path) return;
				// resolve() keeps one spelling per file: relative and absolute paths must not count as two
				const filePath = resolve(path);
				let mtime: number;
				try {
					mtime = statSync(filePath).mtimeMs;
				} catch {
					// deleted between write and stat: nothing left to verify
					return;
				}
				record({ kind: "change", path: filePath, mtime });
			},
		);

		// enforcement has to be at the tool call: a refusal is always true at the moment it is read
		onEvent(
			pi,
			"tool_call",
			{
				where: "session/verification-gate.ts:refusals",
				note: "Refuse: a verification round past the burst limit or on an unchanged tree, an edit after the last round, and done on unverified changes",
			},
			(event: unknown, ctx: ExtensionContext) => {
				const e = event as { toolName?: string; input?: Record<string, unknown> };
				const cfg = resolveVerification();
				const limitMessage = (msg: string | undefined) => {
					if (!msg) return undefined;
					// one warning per burst: silence here would look like the task simply ended
					if (state.warnedBurst !== state.burst) {
						record({ kind: "limit-warn" });
						ctx.ui.notify(
							`${scratchHint(
								`verification: ${ROUND_LIMIT} rounds used in this burst — automatic work stopped, the user decides (unverified: ${distinctPaths(state.pending).join(", ") || "none"})`,
							)}`,
							"warning",
						);
					}
					return { block: true, reason: msg };
				};
				if (e.toolName === "verification") {
					reconcile();
					return limitMessage(e.input?.action === "exclude" ? undefined : refuseVerification(state, cfg));
				}
				if (e.toolName === "edit" || e.toolName === "write") {
					reconcile();
					return limitMessage(refuseEdit(state, cfg));
				}
				if (e.toolName === "watchdog_decide") {
					if (e.input?.decision !== "done") return undefined;
					// a check turn has no usable tools: the demand goes out in the post-stop settle instead
					if (checkWindowOpen) return undefined;
					reconcile();
					const doneMsg = refuseDone(state, cfg);
					if (doneMsg) return limitMessage(scratchHint(doneMsg));
					// the wrap-up goes through (blocking it would wedge the session), so warn the user here
					const left = distinctPaths(state.pending);
					if (cfg.enabled && state.roundsUsed >= ROUND_LIMIT && left.length > 0 && state.warnedBurst !== state.burst) {
						record({ kind: "limit-warn" });
						ctx.ui.notify(
							`${scratchHint(
								`verification: wrapping up with ${left.length} unverified file(s) after ${ROUND_LIMIT} rounds — ${left.join(", ")}`,
							)} The user decides what remains in scope.`,
							"warning",
						);
					}
					return undefined;
				}
				return undefined;
			},
		);

		// Auto verification runs inside the settle boundary so kitty only sees the final settle.
		onEvent(
			pi,
			"agent_before_settle",
			{ where: "session/verification-gate.ts:auto boundary", note: "Continue automatic verification before settle" },
			(event: unknown) => {
				const e = event as { entries?: unknown[]; continue?: boolean; outcome?: string };
				if (e.outcome === "aborted" || waitUserStop) {
					waitUserStop = false;
					return undefined;
				}
				const cfg = resolveVerification();
				if (!cfg.enabled || checkWindowOpen || e.continue) return undefined;
				reconcile();
				const entries = e.entries ?? [];
				const continueWith = (text: string) => ({
					entries: [
						...entries,
						{ type: "custom_message", customType: "pi-kit:verification-gate", content: text, display: true },
					],
					continue: true,
				});
				const automatic = state.automatic;
				if (automatic?.phase === "requested") {
					if (automatic.reminders >= 8) {
						record({ kind: "auto-clear" });
						return continueWith(
							"Automatic verification was not started after repeated prompts. Report that verification did not run; do not claim it passed.",
						);
					}
					record({ kind: "auto-reminder" });
					return continueWith(automatic.prompt ?? "Run the verification tool for the changed files.");
				}
				if (automatic?.phase === "running") {
					if (automatic.exitFile && automatic.artifactPath && existsSync(automatic.exitFile)) {
						const exitCode = readFileSync(automatic.exitFile, "utf8").trim();
						let verdict: Verdict | undefined;
						try {
							const report = readFileSync(automatic.artifactPath, "utf8");
							const detailsPath = join(dirname(automatic.artifactPath), "details.md");
							if (existsSync(detailsPath) && statSync(detailsPath).size > 0) verdict = parseVerdict(report);
						} catch {
							verdict = undefined;
						}
						if (exitCode === "0" && verdict) {
							record({
								kind: "verdict",
								verdict,
								artifactPath: automatic.artifactPath,
								paths: state.verifierSnapshot.map((c) => c.path),
							});
							record({ kind: "auto-handoff" });
							return continueWith(
								`Verification finished. Read and process ${automatic.artifactPath}, then report the outcome.`,
							);
						}
						record({ kind: "auto-handoff" });
						return continueWith(
							`Verification exited with status ${exitCode || "missing"} or without a valid complete report. Inspect ${automatic.artifactPath} and ${automatic.exitFile}; explain the failure and do not claim verification passed.`,
						);
					}
					if (automatic.reminders >= 8) {
						record({ kind: "auto-clear" });
						return continueWith(
							`Automatic verification did not finish after repeated waits. Inspect ${automatic.artifactPath}, ${automatic.exitFile}, and the verifier session; report the failure.`,
						);
					}
					record({ kind: "auto-reminder" });
					return continueWith(
						automatic.guidance ?? `Run tmux wait-for for the verifier, then read ${automatic.artifactPath}.`,
					);
				}
				if (automatic?.phase === "handoff") {
					record({ kind: "auto-clear" });
					return undefined;
				}
				if (state.nudgedBurst === state.burst || state.roundsUsed >= ROUND_LIMIT) return undefined;
				const paths = distinctPaths(state.pending);
				if (paths.length < cfg.minChangedFiles) return undefined;
				const ticket = ticketOf(state);
				const where = `Run the verification tool now with the original task and these files: ${paths.join(", ")} (round ${state.roundsUsed + 1} of ${ROUND_LIMIT}).`;
				const stale =
					ticket === "stale"
						? ` These files changed after verdict ${state.lastVerdict?.verdict}, so that verdict no longer covers them.`
						: "";
				const triage = state.failStreak >= FAIL_SOFT_LIMIT ? ` ${triageNote(state.failStreak)}` : "";
				const prompt = `${GATE_PREFIX} ${paths.length} changed file(s) are unverified: ${paths.join(", ")}.${stale} ${where} Run verification, or use action "exclude" for throwaway scratch files under /tmp. Exclusion does not delete files. Do not exclude project deliverables or user-requested outputs. Do not report completion until the remaining files are covered by a verdict.${triage}`;
				record({ kind: "nudge" });
				record({ kind: "auto-request", prompt });
				return continueWith(prompt);
			},
		);

		// only real human input opens a burst: pi tags extension-injected messages with source "extension",
		// so the watchdog's or this gate's own message cannot refill the budget
		onEvent(
			pi,
			"input",
			{
				where: "session/verification-gate.ts:burst",
				note: "Human input opens a new burst with a fresh round budget (extension-sourced input is ignored)",
			},
			(event: unknown) => {
				const e = event as { source?: string } | undefined;
				if (e?.source === "extension") return;
				record({ kind: "burst" });
			},
		);

		onEvent(
			pi,
			"session_start",
			{
				where: "session/verification-gate.ts:replay",
				note: "Rebuild the ledger from session entries on start/resume/reload",
			},
			(_event: unknown, ctx: ExtensionContext) => {
				if (typeof ctx.cwd === "string" && ctx.cwd) {
					try {
						const root = execFileSync("git", ["-C", ctx.cwd, "rev-parse", "--show-toplevel"], {
							encoding: "utf8",
						}).trim();
						if (root) projectRoot = resolve(root);
					} catch {
						projectRoot = resolve(ctx.cwd);
					}
				}
				replay(ctx);
			},
		);
	}

	// Watchdog check windows are read from public transcript artifacts, like run-limit's freeze: the
	// nudge message opens the window, the terminal markers close it. A resumed session starts with no
	// live window, which matches the watchdog (its window state is in-memory too).
	pi.events.on("message_start", (event: unknown) => {
		const m = (event as { message?: { role?: string; customType?: string } } | undefined)?.message;
		if (m?.role !== "custom") return;
		if (m.customType === DECISION_MESSAGE_TYPE) checkWindowOpen = true;
		else if (
			m.customType === CONTINUATION_MESSAGE_TYPE ||
			m.customType === STOP_MESSAGE_TYPE ||
			m.customType === FOLD_MESSAGE_TYPE
		)
			checkWindowOpen = false;
	});
	pi.events.on(WATCHDOG_STOPPED_EVENT, (event: unknown) => {
		const e = event as WatchdogStoppedPayload | undefined;
		if (e?.reason === "ai-stop" && e.decision === "wait_user") waitUserStop = true;
	});

	return {
		state,
		reconcile,
		exclude,
		refusalToVerify() {
			reconcile();
			return refuseVerification(state, resolveVerification());
		},
		recordVerifierStarted(artifactPath: string, exitFile?: string, done?: string, guidance?: string): void {
			reconcile();
			record({ kind: "verifier", artifactPath });
			if (state.automatic?.phase === "requested" && exitFile && done) {
				record({ kind: "auto-start", artifactPath, exitFile, done, guidance: guidance ?? "" });
			}
		},
		recordVerdictFromReport(expectedArtifactPath?: string) {
			if (!isMain) return undefined;
			const artifactPath = state.verifierArtifactPath;
			if (!artifactPath) return undefined;
			if (expectedArtifactPath && expectedArtifactPath !== artifactPath) return undefined;
			if (!existsSync(artifactPath)) return undefined;
			if (state.verifierSnapshot.length === 0) return undefined; // an empty round cannot clear pending changes
			const detailsPath = join(dirname(artifactPath), "details.md");
			if (!existsSync(detailsPath) || statSync(detailsPath).size === 0) return undefined;
			const report = readFileSync(artifactPath, "utf8");
			const verdict = parseVerdict(report);
			if (!verdict) return undefined;
			record({
				kind: "verdict",
				verdict,
				artifactPath,
				paths: state.verifierSnapshot.map((c) => c.path),
			});
			return verdict;
		},
	};
}
