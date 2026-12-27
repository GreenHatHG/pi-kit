import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	CONTINUATION_MESSAGE_TYPE,
	DECISION_MESSAGE_TYPE,
	FOLD_MESSAGE_TYPE,
	STOP_MESSAGE_TYPE,
} from "pi-kit-contracts";
import { CONTROL_TOOLS, loopText, overrunText, type RunLimitConfig, readKitConfig, toolLoopText } from "./config";
import { ThinkingLoopDetector } from "./loopdetect";
import { canonicalizeArgs, hashResult, ToolLoopDetector } from "./toolloop";

const STATUS_KEY = "run-limit";

// Delegated wall time belongs to the delegate's own session.
const DELEGATION_TOOLS = new Set(["spawn_sub", "web_research", "verification", "advisor"]);

// spawn_sub returns before this later bash wait; a 24m29s wait once caused a false overrun.
const SUBAGENT_WAIT_RE = /\btmux\s+-L\s+\S*sub\S*\s+wait-for\b/;

function isDelegationWait(toolName: string, args: unknown): boolean {
	if (DELEGATION_TOOLS.has(toolName)) return true;
	if (toolName === "bash") {
		const command = (args as { command?: unknown } | undefined)?.command;
		if (typeof command === "string" && SUBAGENT_WAIT_RE.test(command)) return true;
	}
	return false;
}

// tool_execution_end carries no args, so delegation-wait call ids are remembered at start.
const skippedToolCalls = new Set<string>();

const OVERRUN_CUSTOM_TYPE = "run-limit-overrun";

// Long gaps are dead network waits, not model work. Keep this above normal reasoning/tool-arg pauses.
const STALL_GAP_MS = 60_000;

const TICK_MS = 1_000;

const MAX_FIRES = 2;

const LOOP_CUSTOM_TYPE = "run-limit-loop";

const TOOL_LOOP_CUSTOM_TYPE = "run-limit-tool-loop";

export default function runLimitExtension(pi: ExtensionAPI): void {
	let cfg: RunLimitConfig | undefined;
	let workMs: number | null = null;
	let pendingMs = 0;
	let lastStreamTick: number | null = null;
	let toolStartedAt: number | null = null;
	let fires = 0;
	const pendingSteers: Array<{ customType: string; content: string }> = [];
	let lastFireMark = 0;
	let watchdogFrozen = false;
	let loopDetector: ThinkingLoopDetector | null = null;
	let loopFires = 0;
	let toolLoop = new ToolLoopDetector();
	let toolRound = 0;
	const inFlight = new Map<string, { name: string; argsKey: string; round: number }>();
	let toolLoopFires = 0;
	let tick: ReturnType<typeof setInterval> | undefined;
	let lastTickAt = 0;
	// False once the run settles; keeps the 1s tick from repainting a stale status line.
	let runActive = false;

	function resetExchange(): void {
		runActive = false;
		workMs = null;
		pendingMs = 0;
		lastStreamTick = null;
		toolStartedAt = null;
		fires = 0;
		lastFireMark = 0;
		pendingSteers.length = 0;
		watchdogFrozen = false;
		loopDetector = null;
		loopFires = 0;
		toolLoop = new ToolLoopDetector();
		toolRound = 0;
		inFlight.clear();
		toolLoopFires = 0;
		skippedToolCalls.clear();
	}

	function fmt(min: number): string {
		return min >= 1 ? `${Math.floor(min)}m` : `${Math.round(min * 60)}s`;
	}

	// Include open tools so a hung tool can trip the fuse.
	function confirmedMs(): number {
		return (workMs ?? 0) + (toolStartedAt !== null ? Date.now() - toolStartedAt : 0);
	}

	function displayMs(): number {
		return confirmedMs() + pendingMs;
	}

	function updateStatus(ctx: ExtensionContext | undefined): void {
		if (!ctx) return;
		try {
			if (!cfg || cfg.maxrunMinutes === 0 || displayMs() === 0 || !runActive) {
				ctx.ui.setStatus(STATUS_KEY, undefined);
				return;
			}
			const armed = fires > 0 ? " fired" : "";
			ctx.ui.setStatus(STATUS_KEY, `⏱ ${fmt(displayMs() / 60000)}/${fmt(cfg.maxrunMinutes)}${armed}`);
		} catch {
			// No-UI setups like print mode: ignore
		}
	}

	function commitPending(): void {
		if (pendingMs <= 0) return;
		if (workMs === null) workMs = 0;
		workMs += pendingMs;
		pendingMs = 0;
	}

	function queueSteer(customType: string, content: string): void {
		pendingSteers.push({ customType, content });
	}

	// ctx.abort() is fire-and-forget; sending before settle strands the steer in the aborted run.
	// Deliver after agent_settled so triggerTurn starts a fresh run that can answer.
	function deliverPendingSteers(): void {
		if (pendingSteers.length === 0) return;
		const queued = pendingSteers.splice(0);
		for (const { customType, content } of queued) {
			try {
				pi.sendMessage({ customType, content, display: true }, { triggerTurn: true });
			} catch {
				// Stale session makes every pi call throw; the fuse just stays spent for this fire.
			}
		}
	}

	function tickOnce(): void {
		const now = Date.now();
		const dt = now - lastTickAt;
		lastTickAt = now;
		if (!cfg || cfg.maxrunMinutes === 0 || watchdogFrozen) return;
		if (lastStreamTick !== null) {
			const gap = now - lastStreamTick;
			if (gap <= STALL_GAP_MS) pendingMs += dt;
			else pendingMs = 0;
		}
		// Pending time is unknowable and must never fire the fuse.
		if (fires < MAX_FIRES) {
			const confirmed = confirmedMs();
			if (confirmed - lastFireMark >= cfg.maxrunMinutes * 60_000) {
				fires++;
				lastFireMark = confirmed;
				try {
					ctxAbort();
					queueSteer(OVERRUN_CUSTOM_TYPE, overrunText(Math.floor(confirmed / 60000), cfg.maxrunMinutes, cfg.message));
				} catch {
					// A stale session makes every pi call throw; the fuse just stays spent for this fire.
				}
			}
		}
		updateStatus(currentCtx);
	}

	// Runs can end without a stream "done" or a tool end (Esc, ctx.abort, mid-tool kill).
	// Finalize here or the tick keeps counting a stale pendingMs/toolStartedAt after settle.
	function finalizeRun(): void {
		if (toolStartedAt !== null) {
			if (workMs === null) workMs = 0;
			workMs += Date.now() - toolStartedAt;
			toolStartedAt = null;
		}
		if (lastStreamTick !== null) {
			lastStreamTick = null;
			pendingMs = 0;
		} else {
			commitPending();
		}
	}

	// The tick has no event ctx; abort needs the latest live one.
	let currentCtx: ExtensionContext | undefined;
	function ctxAbort(): void {
		try {
			currentCtx?.abort();
			currentCtx?.ui.notify(
				`run-limit: work time exceeded ${cfg?.maxrunMinutes}m, run aborted and re-examine notice sent`,
				"warning",
			);
		} catch {
			// Stale session: nothing to abort into.
		}
	}

	pi.on("session_start", (_event, ctx) => {
		currentCtx = ctx;
		// Durable limits come from the shared piKit.runlimit settings section; per-field fallback
		// means a broken key weakens a limit to its default instead of disabling the guard.
		cfg = readKitConfig();
		resetExchange();
		lastTickAt = Date.now();
		if (tick) clearInterval(tick);
		tick = setInterval(tickOnce, TICK_MS);
		tick.unref?.();
		tickOnce();
		updateStatus(ctx);
	});

	pi.on("agent_settled", () => {
		finalizeRun();
		runActive = false;
		updateStatus(currentCtx);
		deliverPendingSteers();
	});

	pi.on("message_update", (event) => {
		if (!cfg || cfg.maxrunMinutes === 0) return;
		const ev = event.assistantMessageEvent;
		if (!ev) return;
		runActive = true;
		if (ev.type === "start") {
			lastStreamTick = null; // TTFT does not count.
			pendingMs = 0;
			loopDetector = cfg.maxrep > 0 && loopFires < 1 ? new ThinkingLoopDetector(cfg.maxrep) : null;
			toolRound++; // every new assistant message starts a new call round
			return;
		}
		if (ev.type === "done" || ev.type === "error") {
			commitPending();
			lastStreamTick = null;
			loopDetector = null;
			return;
		}
		if (lastStreamTick === null) {
			pendingMs = 0;
		} else {
			commitPending();
		}
		lastStreamTick = Date.now();
		checkThinkingLoop(ev, currentCtx);
	});

	function checkThinkingLoop(ev: { type: string; delta?: string }, ctx: ExtensionContext | undefined): void {
		if (!loopDetector || ev.type !== "thinking_delta" || typeof ev.delta !== "string") return;
		const repeats = loopDetector.observe(ev.delta);
		if (repeats < (cfg?.maxrep ?? Infinity)) return;
		loopFires++;
		loopDetector = null;
		try {
			ctx?.abort();
			queueSteer(LOOP_CUSTOM_TYPE, loopText(repeats, cfg?.message));
			ctx?.ui.notify(`run-limit: stuck thinking loop detected (${repeats} repeats), aborted`, "warning");
		} catch {
			// Stale session: the abort already happened or nothing was running.
		}
	}

	pi.on("tool_execution_start", (event) => {
		if (isDelegationWait(event.toolName, event.args)) {
			skippedToolCalls.add(event.toolCallId);
			return;
		}
		inFlight.set(event.toolCallId, {
			name: event.toolName,
			argsKey: canonicalizeArgs(event.args),
			round: toolRound,
		});
		runActive = true;
		if (!cfg || cfg.maxrunMinutes === 0 || watchdogFrozen) return;
		toolStartedAt = Date.now();
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const skipped = skippedToolCalls.delete(event.toolCallId);
		const flight = inFlight.get(event.toolCallId);
		inFlight.delete(event.toolCallId);
		if (skipped) return;
		if (flight) checkToolLoop(event, flight, ctx);
		// A tool spanning a watchdog freeze was committed at nudge time.
		if (toolStartedAt === null) return;
		if (workMs === null) workMs = 0;
		workMs += Date.now() - toolStartedAt;
		toolStartedAt = null;
		updateStatus(ctx);
	});

	function checkToolLoop(
		event: { toolName: string; result: unknown; isError: boolean },
		flight: { name: string; argsKey: string; round: number },
		ctx: ExtensionContext | undefined,
	): void {
		if (!cfg || cfg.maxcall === 0 || toolLoopFires > 0) return;
		if (CONTROL_TOOLS.has(event.toolName)) return;
		// A changed error flag is progress and resets the identical-result run.
		const runLen = toolLoop.observe(
			flight.name,
			flight.argsKey,
			hashResult(event.result),
			event.isError === true,
			flight.round,
		);
		// Corpus: identical errors >=3 were always loops; the success threshold stays higher.
		const threshold = event.isError ? Math.max(cfg.maxcall - 1, 2) : cfg.maxcall;
		if (runLen < threshold) return;
		toolLoopFires++;
		try {
			ctx?.abort();
			queueSteer(TOOL_LOOP_CUSTOM_TYPE, toolLoopText(flight.name, runLen, cfg.message));
			ctx?.ui.notify(`run-limit: repeated identical "${flight.name}" call x${runLen}, aborted`, "warning");
		} catch {
			// Stale session: the abort already happened or nothing was running.
		}
	}

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		updateStatus(ctx);
	});

	// Watchdog check time is overhead: freeze on nudge and resume on terminal custom markers.
	pi.on("message_start", (event, ctx) => {
		currentCtx = ctx;
		if (event.message.role === "custom") {
			const ct = (event.message as { customType?: string }).customType;
			if (ct === DECISION_MESSAGE_TYPE) {
				watchdogFrozen = true;
				// Commit pre-freeze tool time now so its later end cannot count the frozen span.
				if (toolStartedAt !== null) {
					if (workMs === null) workMs = 0;
					workMs += Date.now() - toolStartedAt;
					toolStartedAt = null;
				}
			} else if (ct === CONTINUATION_MESSAGE_TYPE || ct === STOP_MESSAGE_TYPE || ct === FOLD_MESSAGE_TYPE)
				watchdogFrozen = false;
			return;
		}
		if (event.message.role !== "user") return;
		const content = event.message.content;
		const text = Array.isArray(content)
			? content
					.filter((b): b is { type: "text"; text: string } => b.type === "text")
					.map((b) => b.text)
					.join(" ")
			: typeof content === "string"
				? content
				: "";
		if (text.startsWith("[Automated")) return; // Automated injections must not reset the exchange.
		resetExchange();
		updateStatus(ctx);
	});
}
