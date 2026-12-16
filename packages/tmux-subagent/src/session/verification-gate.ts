/**
 * Verification gate (main session only). Verdicts are parsed from the verifier's report file and
 * changes come from successful write/edit results — never from the model's own summary.
 *
 * A burst, not a nag: one human reply buys ROUND_LIMIT rounds, then edits and further rounds are
 * refused until the human speaks again. Enforcement is a refusal at the tool_call (always true when
 * read, cannot pile up) plus at most one settle message built from live state.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isEditToolResult, isWriteToolResult } from "@earendil-works/pi-coding-agent";
import {
	CONTINUATION_MESSAGE_TYPE,
	DECISION_MESSAGE_TYPE,
	FOLD_MESSAGE_TYPE,
	STOP_MESSAGE_TYPE,
	WATCHDOG_STOPPED_EVENT,
	type WatchdogStoppedPayload,
} from "@jooooody0710/pi-kit-contracts";
import { FAIL_SOFT_LIMIT, ROUND_LIMIT, resolveVerification, type VerificationSettings } from "../core/config";
import { resolveProcessRole } from "../core/pane";
import { onEvent } from "../registry";

/** The ledger lives in session entries, so /reload and resume keep the round budget. */
const ENTRY_TYPE = "verification-gate";

/** Every injected message starts with this, so the transcript shows its source. */
const GATE_PREFIX = "[verification gate]";

export type Verdict = "PASS" | "FAIL" | "PARTIAL";

/** A pending change: path + the mtime observed when the write/edit succeeded. */
interface PendingChange {
	path: string;
	mtime: number;
}

/** One line in the gate's ledger, persisted as a custom entry. */
type LedgerEntry =
	| { kind: "change"; path: string; mtime: number }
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
	/** The pending set when the verifier started: its verdict covers these and nothing edited after. */
	verifierSnapshot: PendingChange[];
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
	} else if (entry.kind === "verifier") {
		s.roundsUsed += 1;
		s.verifierArtifactPath = entry.artifactPath;
		s.verifierSnapshot = s.pending.map((c) => ({ ...c }));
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
	refusalToVerify(): string | undefined;
	recordVerifierStarted(artifactPath: string): void;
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
							`verification: ${ROUND_LIMIT} rounds used in this burst — automatic work stopped, the user decides (unverified: ${distinctPaths(state.pending).join(", ") || "none"})`,
							"warning",
						);
					}
					return { block: true, reason: msg };
				};
				if (e.toolName === "verification") return limitMessage(refuseVerification(state, cfg));
				if (e.toolName === "edit" || e.toolName === "write") return limitMessage(refuseEdit(state, cfg));
				if (e.toolName === "watchdog_decide") {
					if (e.input?.decision !== "done") return undefined;
					// a check turn has no usable tools: the demand goes out in the post-stop settle instead
					if (checkWindowOpen) return undefined;
					const doneMsg = refuseDone(state, cfg);
					if (doneMsg) return limitMessage(doneMsg);
					// the wrap-up goes through (blocking it would wedge the session), so warn the user here
					const left = distinctPaths(state.pending);
					if (cfg.enabled && state.roundsUsed >= ROUND_LIMIT && left.length > 0 && state.warnedBurst !== state.burst) {
						record({ kind: "limit-warn" });
						ctx.ui.notify(
							`verification: wrapping up with ${left.length} unverified file(s) after ${ROUND_LIMIT} rounds — ${left.join(", ")}`,
							"warning",
						);
					}
					return undefined;
				}
				return undefined;
			},
		);

		// one message per burst, built from live state at delivery time
		onEvent(
			pi,
			"agent_settled",
			{
				where: "session/verification-gate.ts:settle message",
				note: "On the completion settle with unverified non-trivial changes: one coalesced message per burst, rendered from live state",
			},
			async (event: unknown, _ctx: ExtensionContext) => {
				// a user abort is the user acting, not the model finishing: stay quiet
				if ((event as { aborted?: boolean } | undefined)?.aborted === true) return;
				// pi only settles when no boundary handler requested a continuation, so this settle IS a
				// completion boundary; a wait_user stop is the one model-driven stop that is not one
				if (waitUserStop) {
					waitUserStop = false;
					return;
				}

				const cfg = resolveVerification();
				if (!cfg.enabled) return;
				if (state.nudgedBurst === state.burst) return;
				// a spent burst already refused edits and rounds: another message adds nothing
				if (state.roundsUsed >= ROUND_LIMIT) return;
				const paths = distinctPaths(state.pending);
				if (paths.length < cfg.minChangedFiles) return;

				record({ kind: "nudge" });
				const ticket = ticketOf(state);
				const where = state.verifierArtifactPath
					? `You already started a round: read its report at ${state.verifierArtifactPath}.`
					: `Run the verification tool now with the original task and these files: ${paths.join(", ")} (round ${state.roundsUsed + 1} of ${ROUND_LIMIT}).`;
				const stale =
					ticket === "stale"
						? ` These files changed after verdict ${state.lastVerdict?.verdict}, so that verdict no longer covers them.`
						: "";
				const triage = state.failStreak >= FAIL_SOFT_LIMIT ? ` ${triageNote(state.failStreak)}` : "";
				pi.sendUserMessage(
					`${GATE_PREFIX} ${paths.length} changed file(s) are unverified: ${paths.join(", ")}.${stale} ${where} Do not report completion until a verdict covers them.${triage}`,
					{ deliverAs: "followUp" },
				);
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
		refusalToVerify() {
			return refuseVerification(state, resolveVerification());
		},
		recordVerifierStarted(artifactPath: string): void {
			record({ kind: "verifier", artifactPath });
		},
		recordVerdictFromReport(expectedArtifactPath?: string) {
			if (!isMain) return undefined;
			const artifactPath = state.verifierArtifactPath;
			if (!artifactPath) return undefined;
			if (expectedArtifactPath && expectedArtifactPath !== artifactPath) return undefined;
			if (!existsSync(artifactPath)) return undefined;
			if (state.verifierSnapshot.length === 0) return undefined; // the "PASS with paths: []" bug: an empty round would clear the pending set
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
