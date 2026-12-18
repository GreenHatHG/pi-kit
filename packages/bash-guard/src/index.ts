/**
 * pi-kit-bash-guard: three jobs, all at the tool boundary.
 *
 * 1. Inject `[BASH OUTPUT DISCIPLINE]` once per session (see `framing.ts`), so the model writes
 *    bounded output up front.
 * 2. On `tool_call`: refuse degenerate tool arguments, fence bash in a read-only session, block
 *    unbounded scans rooted at `$HOME`/`/`/a system dir, and cap search commands at 300s.
 * 3. On `tool_result`: swap large bash/powershell output for "a few key lines + the full file path
 *    + a rewrite hint", so the model fixes the command instead of re-running it.
 *
 * Design rule (same as plan-mode): don't touch systemPrompt, the tool set, or `context` handlers —
 * content swaps are append-only edits at the tail of history, so no prompt-cache rebuild.
 */

import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assessOutput, describeLimit } from "./analyze";
import { validateToolArgs } from "./arg-guard";
import { buildAuditPrompt } from "./audit";
import { classifyCommand } from "./classify";
import { CONFIG_CUSTOM_TYPE, parseCommandArgs, readKitConfig, readPersistedConfig } from "./config";
import { buildDisciplineText, buildFenceText } from "./framing";
import { buildGuardMessage } from "./guard-message";
import { cleanupTempDirs, type OutputDetails, resolveFullOutputPath, type TempStorage } from "./output-file";
import { flagMode, judgeReadOnlyCommand, MODE_FLAG, READ_ONLY_MODE } from "./read-only";
import { detectBlockedScan } from "./scan-detect";
import {
	EXACT_REPEAT_BLOCK_AT,
	exactRepeatBlockMessage,
	measureExactRepeatStreak,
	measureSilentStreak,
	normalizeCommand,
	STREAK_BLOCK_AT,
	shapeOf,
	streakBlockMessage,
} from "./streak-guard";
import { isSearchCommand, SEARCH_TIMEOUT_SECONDS, searchTimeoutInjection } from "./timeout-guard";

/** Status bar key. */
const STATUS_KEY = "bash-guard";

/** customType for the opening discipline message and config persistence. */
const FRAMING_CUSTOM_TYPE = "bash-guard-framing";

/** Tools the guard watches. */
const GUARDED_TOOLS = new Set(["bash", "powershell"]);

/** Cap on the intercepted-command set; clear it when full so it can't grow forever. */
const MAX_TRACKED_COMMANDS = 200;

/** Marker for pi's bash timeout error (e.g. `Command timed out after 600 seconds`). */
const TIMEOUT_SIGNAL = /timed out after \d+ seconds/i;

/**
 * Hint added when we hit a timeout and output is small (so the size guard never fired).
 *
 * Search commands only: we silently cap those at 300s and the model can't see that edit. Other
 * timeouts come from a `timeout` the model or user set, and pi's own error is enough.
 */
const TIMEOUT_HINT =
	"[BASH TIMEOUT GUARD] Search commands are capped at 300s by bash-guard. Raising the timeout past 300s won't help — the cap is re-applied " +
	"(a smaller explicit timeout is honored). This scan was killed mid-run, so its results may be incomplete. Narrow it instead: " +
	"`rg -l <pattern> <dir>` with `-g '!**/node_modules/**'` exclusions (a trailing `| grep -v dir` still reads every file), or use `mdfind -name`.";

export default function bashGuardExtension(pi: ExtensionAPI): void {
	pi.registerFlag(MODE_FLAG, {
		type: "string",
		description:
			'Read-only fence mode for this session (e.g. "advisor"). Unknown values fail closed: all bash is blocked.',
	});
	/** Fence mode lives in argv, not env: a fenced session must not leak the fence into children it starts. */
	const fenceMode = (): string | undefined => flagMode(pi.getFlag(MODE_FLAG));
	let cfg = readKitConfig(pi);
	let hitCount = 0;
	let exhaustHits = 0;
	/** Fence hits: kept apart from output-guard hits, they mean different things. */
	let fenceHits = 0;
	let streakHits = 0;
	let argGuardHits = 0;
	let framingDelivered = false;
	let escalationWarningDelivered = false;
	const guardedCommands = new Set<string>();
	const tempDirs = new Set<string>();
	const tempStorage: TempStorage = { nextFile: 0 };

	function persistConfig(): void {
		try {
			pi.appendEntry(CONFIG_CUSTOM_TYPE, { ...cfg });
		} catch {
			// Save failure isn't fatal: config is still right in this process, just lost on resume
		}
	}

	function updateStatus(ctx: ExtensionContext | undefined): void {
		if (!ctx) return;
		const mode = fenceMode();
		try {
			// In a fenced process the mode matters even when the output guard is off, so show it either way
			if (!cfg.enabled && mode === undefined) {
				ctx.ui.setStatus(STATUS_KEY, undefined);
				return;
			}
			const label = mode === undefined ? "🛡 bash-guard" : mode === READ_ONLY_MODE ? "🛡 read-only" : `🛡 ${mode}`;
			const hits = mode === undefined ? hitCount : fenceHits;
			ctx.ui.setStatus(STATUS_KEY, hits > 0 ? `${label} ×${hits}` : label);
		} catch {
			// No-UI setups like print mode: ignore
		}
	}

	// ── Session restore: replay config and framing latch, reset counters ───────────
	pi.on("session_start", (_event, ctx) => {
		hitCount = 0;
		exhaustHits = 0;
		fenceHits = 0;
		streakHits = 0;
		argGuardHits = 0;
		framingDelivered = false;
		escalationWarningDelivered = false;
		tempStorage.dir = undefined;
		tempStorage.dirPromise = undefined;
		tempStorage.nextFile = 0;
		const branch = ctx.sessionManager?.getBranch?.() ?? [];
		const persisted = readPersistedConfig(branch);
		cfg = persisted ?? readKitConfig(pi);
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
			if (entry?.type === "custom" && entry.customType === FRAMING_CUSTOM_TYPE) {
				framingDelivered = (entry.data as { delivered?: boolean } | undefined)?.delivered === true;
				break;
			}
		}
		updateStatus(ctx);
	});

	// ── Opening soft hint: inject once, cache-safe ────────────────────────────────
	pi.on("before_agent_start", () => {
		const mode = fenceMode();
		const wantFence = mode !== undefined; // A fenced process always needs the notice, even if the guard or hint is off
		const wantDiscipline = cfg.enabled && cfg.hint;
		if ((!wantDiscipline && !wantFence) || framingDelivered) return;
		framingDelivered = true;
		try {
			pi.appendEntry(FRAMING_CUSTOM_TYPE, { delivered: true });
		} catch {
			// Ignore: the next resume just re-injects the discipline text, harmless
		}
		const parts: string[] = [];
		if (wantDiscipline) parts.push(buildDisciplineText(cfg));
		if (wantFence) parts.push(buildFenceText());
		return {
			message: {
				customType: FRAMING_CUSTOM_TYPE,
				content: parts.join("\n\n"),
				display: false,
			},
		};
	});

	// Compaction can drop the earlier custom message; re-inject on the next agent run.
	pi.on("session_compact", () => {
		framingDelivered = false;
	});

	// ── Pre-run block: fence the command, then block unbounded scans, then cap search timeouts ──
	pi.on("tool_call", (event, ctx) => {
		// Generic argument guard runs first and covers EVERY tool, not just bash: a tool call is
		// an API call, and a degenerate argument (a path repeated ~2000 times, a negative limit,
		// a runaway string) should be refused before it touches the filesystem. `read`/`write`/
		// `edit`/`grep` all pass a `path`; offsets and limits pass numbers; both shapes are checked
		// by key, so no per-tool list is needed.
		if (cfg.argGuard) {
			const argVerdict = validateToolArgs(event.input);
			if (!argVerdict.ok) {
				argGuardHits++;
				updateStatus(ctx);
				return { block: true, reason: argVerdict.reason };
			}
		}

		if (!GUARDED_TOOLS.has(event.toolName)) return;
		const input = event.input as { command?: unknown; timeout?: unknown } | undefined;
		const command = typeof input?.command === "string" ? input.command : "";

		// Read-only fence runs first: a denied command should never reach the output guard's logic.
		// It is flag-driven, so it applies even if the output guard itself is switched off.
		const mode = fenceMode();
		if (mode !== undefined) {
			if (mode !== READ_ONLY_MODE) {
				// Unknown mode value means the injection is broken; fail closed instead of handing out bash
				return {
					block: true,
					reason: `[BASH READ-ONLY FENCE] unknown --pi-kit-bash-guard-mode="${mode}"; all bash is blocked until it is fixed.`,
				};
			}
			if (command !== "") {
				const verdict = judgeReadOnlyCommand(command);
				if (!verdict.ok) {
					fenceHits++;
					updateStatus(ctx);
					return { block: true, reason: `[BASH READ-ONLY FENCE] ${verdict.reason}` };
				}
			}
		}

		if (!cfg.enabled) return;
		if (command === "") return;

		// Silent same-shape loop guard: block when the assistant has been firing one command shape
		// with no text in between (both known death loops look like this). Runs before the scan block
		// so a stuck loop can't waste a scan.
		if (cfg.streakBlock) {
			const shape = shapeOf(command);
			if (shape !== null) {
				const branch = ctx.sessionManager?.getBranch?.() ?? [];
				// Tier 1: byte-for-byte identical command repeated with no text in between — block fast,
				// since rerunning it unchanged can only return the same result.
				const exactStreak = measureExactRepeatStreak(branch, command);
				if (exactStreak + 1 >= EXACT_REPEAT_BLOCK_AT) {
					streakHits++;
					updateStatus(ctx);
					return { block: true, reason: exactRepeatBlockMessage(exactStreak + 1) };
				}
				// Tier 2: same shape (program + subcommand) with varying args — legitimate silent work
				// (e.g. running different test files), so use the calibrated higher threshold.
				const streak = measureSilentStreak(branch, shape);
				if (streak + 1 >= STREAK_BLOCK_AT) {
					streakHits++;
					updateStatus(ctx);
					return { block: true, reason: streakBlockMessage(streak + 1) };
				}
			}
		}

		if (cfg.scanBlock) {
			const hit = detectBlockedScan(command, { home: homedir() });
			if (hit) {
				try {
					ctx.ui.notify(`Blocked unbounded scan: ${hit.tool} → ${hit.root}`, "warning");
				} catch {
					// No-UI setup: ignore
				}
				return { block: true, reason: hit.reason };
			}
		}

		// Cap search commands at 5 minutes: pi's `tool_call` input is mutable, so rewrite `timeout` in place.
		// Missing `timeout` or over 300s both become 300; a smaller model-set value is kept.
		const injection = searchTimeoutInjection(command, input ?? {});
		if (injection !== null && input) {
			const had = typeof input.timeout === "number" ? input.timeout : undefined;
			input.timeout = injection;
			if (had !== undefined && had > SEARCH_TIMEOUT_SECONDS) {
				try {
					ctx.ui.notify(`Capped search timeout ${had}s → ${injection}s`, "warning");
				} catch {
					// No-UI setup: ignore
				}
			}
		}
		return;
	});

	// ── Hard block when over the limit ────────────────────────────────────────────
	pi.on("tool_result", async (event, ctx) => {
		if (!cfg.enabled) return;
		if (!GUARDED_TOOLS.has(event.toolName)) return;
		const textParts = event.content.filter((part) => part.type === "text");
		if (textParts.length === 0) return;
		const text = textParts.map((part) => (part.type === "text" ? part.text : "")).join("\n");

		const input = event.input as { command?: unknown } | undefined;
		const command = typeof input?.command === "string" ? input.command : "";

		const commandClass = classifyCommand(command);
		// Process output uses the tight limit (maxBytes); everything else uses the wide payload limit.
		// Each tier is separate: either 0 means no byte limit for that tier; the master switch is `cfg.enabled`.
		const effectiveLimit = commandClass === "exhaust" ? cfg.maxBytes : cfg.payloadMaxBytes;
		const details = event.details as OutputDetails | undefined;
		const truncation = details?.truncation;
		const builtinTruncated = truncation?.truncated === true;
		const measuredAssessment = assessOutput(text, { maxBytes: effectiveLimit });
		const assessment =
			builtinTruncated && typeof truncation.totalLines === "number" && typeof truncation.totalBytes === "number"
				? {
						...measuredAssessment,
						exceeded: effectiveLimit > 0 && truncation.totalBytes > effectiveLimit,
						totalLines: truncation.totalLines,
						totalBytes: truncation.totalBytes,
					}
				: measuredAssessment;
		if (!assessment.exceeded) {
			// Timeout errors are usually tiny, so the size limit misses them; only our silently-capped search commands need the hint.
			if (event.isError && TIMEOUT_SIGNAL.test(text) && isSearchCommand(command)) {
				return { content: [{ type: "text" as const, text: `${text}\n\n${TIMEOUT_HINT}` }], details: event.details };
			}
			return;
		}

		const fullPath = await resolveFullOutputPath(text, details, builtinTruncated, tempDirs, tempStorage);

		// Only process output gets repeat and escalation warnings; re-reading valuable payload is fine.
		let repeatCommand = false;
		let showEscalationWarning = false;
		if (commandClass === "exhaust") {
			const normalized = normalizeCommand(command);
			repeatCommand = normalized !== "" && guardedCommands.has(normalized);
			if (normalized !== "") {
				if (guardedCommands.size >= MAX_TRACKED_COMMANDS) guardedCommands.clear();
				guardedCommands.add(normalized);
			}
			exhaustHits++;
			showEscalationWarning = exhaustHits >= 3 && !escalationWarningDelivered;
			if (showEscalationWarning) escalationWarningDelivered = true;
		}
		hitCount++;
		updateStatus(ctx);

		const guardText = buildGuardMessage({
			text,
			assessment,
			command,
			commandClass,
			fullPath,
			builtinTruncated,
			isError: event.isError,
			cfg,
			escalationCount: exhaustHits,
			showEscalationWarning,
			repeatCommand,
		});

		return { content: [{ type: "text" as const, text: guardText }], details: event.details };
	});

	// ── /bash-guard config command ─────────────────────────────────────────────────
	pi.registerCommand("bash-guard", {
		description:
			"Toggle or configure the bash output guard (on | off | status | scan <on|off> | hint <on|off> | arg <on|off> | streak <on|off> | bytes <n> | payload <n> | preview <head> [tail] | audit [project])",
		handler: async (args, ctx) => {
			const result = parseCommandArgs(args, cfg);
			if (result.kind === "error") {
				ctx.ui.notify(result.message, "error");
				return;
			}
			if (result.kind === "audit") {
				// The audit is just a user message: the agent scans the session history with its normal
				// tools (which this very guard polices) and replies with numbered suggestions. We send it
				// straight away; the user picks one by replying with a number. pi.sendUserMessage is
				// async and swallows its own errors, so check idle first (pi's own example does this).
				if (!ctx.isIdle()) {
					ctx.ui.notify(
						"bash-guard audit: the agent is busy — wait for the current turn to finish, then retry",
						"error",
					);
					return;
				}
				// getSessionDir() is the only reliable source: a custom/CLI session dir is flat, and the
				// encoded-cwd guess would name a directory that does not exist.
				pi.sendUserMessage(
					buildAuditPrompt({
						cwd: ctx.cwd,
						scope: result.scope,
						sessionDir: ctx.sessionManager.getSessionDir(),
						cfg,
					}),
				);
				return;
			}
			if (result.kind === "status") {
				const mode = fenceMode();
				const fenceLine =
					mode === undefined
						? "readonly fence: off (--pi-kit-bash-guard-mode not set)"
						: mode === READ_ONLY_MODE
							? `readonly fence: on (advisor allow list); blocked ${fenceHits}`
							: `readonly fence: UNKNOWN mode "${mode}" -> all bash blocked (fail-closed)`;
				ctx.ui.notify(
					`bash-guard: ${cfg.enabled ? "on" : "off"}; hint ${cfg.hint ? "on" : "off"}; arg-guard ${cfg.argGuard ? "on" : "off"} (${argGuardHits}); streak ${cfg.streakBlock ? "on" : "off"} (${streakHits}); exhaust limit ${describeLimit({ maxBytes: cfg.maxBytes })}; ` +
						`payload ${describeLimit({ maxBytes: cfg.payloadMaxBytes })}; scan-block ${cfg.scanBlock ? "on" : "off"}; ` +
						`preview head ${cfg.previewHead} / tail ${cfg.previewTail} (errors ${cfg.errorPreviewTail}); hits ${hitCount}; ${fenceLine}`,
					"info",
				);
				return;
			}
			cfg = result.config;
			persistConfig();
			updateStatus(ctx);
			ctx.ui.notify(
				cfg.enabled
					? `bash-guard on: exhaust ${describeLimit({ maxBytes: cfg.maxBytes })} / payload ${describeLimit({ maxBytes: cfg.payloadMaxBytes })}`
					: "bash-guard off",
				"info",
			);
		},
	});

	// ── Clean up temp dirs we created ─────────────────────────────────────────────────
	pi.on("session_shutdown", async () => {
		await cleanupTempDirs(tempDirs);
	});
}
