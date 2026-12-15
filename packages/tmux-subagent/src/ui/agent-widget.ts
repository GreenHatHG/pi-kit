/**
 * Live list of this conversation's sub-agents above the editor (main session, interactive TUI only).
 * Data comes from tmux itself: list-sessions for liveness (filtered by the owner option), capture-pane
 * for the screen, the run dir's exit file for the final state. Display only: it never throws into the
 * main session and never touches the wait-for / exit protocol.
 *
 * The widget is created by a custom entry appended at startup, so a restored session or a reload
 * replays it and the widget comes back by itself: pi renders entry components before extension widgets,
 * so the marker turns polling on before the first widget render.
 */
import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { resolvePaths } from "../core/paths";
import { captureSubagentPane, listSubagentSessions, runTmux } from "../core/tmux";
import { onEvent } from "../registry";
import { manualAttachCmd, openAttach, overlayAvailable, popupMsg } from "./attach-open";

/** Session entry that creates the widget; also the marker that brings it back on restore. */
const AGENT_WIDGET_ENTRY = "pi-subagent-pad";

const WIDGET_KEY = "subagents";
// one list-sessions per tick, so an idle session costs one cheap tmux call a second
const POLL_MS = 1000;
const LINGER_MS = 8000;
const COLLAPSED_MAX = 5;
const TAIL_LINES = 6;
const EXPANDED_MAX = 14;

interface AgentRow {
	session: string;
	mode: string;
	activity: string;
	tail: string[];
	end?: { ok: boolean; note: string; at: number };
	/** first-seen time, so the row shows the whole run, not the current tick */
	start: number;
}

// ---------- widget state ----------

const rows = new Map<string, AgentRow>();
let ctxRef: ExtensionContext | undefined;
let widgetTui: TUI | undefined;
let installed = false;
let wantWidget = false;
let ticking = false;
let timer: ReturnType<typeof setInterval> | undefined;
// ctrl+o never worked reliably here, so clicks own the expanded state
let expanded = false;
// line ranges of the last render, to map a click back to an agent
let hitRows: Array<{ session: string; start: number; end: number }> = [];
let lastSig = "";

/** Mode emoji: one glance tells task from advisor from web-research. */
const MODE_EMOJI: Record<string, string> = {
	task: "🛠️",
	advisor: "🧭",
	"web-research": "🌐",
};

// ---------- reading a pane ----------

/** pi's own chrome (borders, editor rules, footer, metrics) says nothing about the task, so skip it. */
function isChrome(line: string): boolean {
	const t = line.trim();
	if (!t) return true;
	if (/^[─━═╌┄┈╭╮╰╯│┃┌┐└┘├┤┬┴┼▔▁]+$/.test(t)) return true;
	if (t.startsWith("[metrics]")) return true;
	if (t.includes("↑") && t.includes("↓")) return true;
	if (t.startsWith("↳") && t.includes("tokens")) return true;
	if (/[🛡⏱]/u.test(t) && t.length < 100) return true;
	if (/^(~|\/)\S*\s*\(\S+\)$/.test(t)) return true;
	return false;
}

/** Content lines of a captured pane, oldest first. */
function paneContent(raw: string): string[] {
	return raw
		.split("\n")
		.map((line) => line.replace(/\s+$/, ""))
		.filter((line) => !isChrome(line));
}

function endState(session: string): { ok: boolean; note: string; at: number } {
	try {
		const raw = readFileSync(resolvePaths(session).exitFile, "utf8").trim();
		if (raw === "0") return { ok: true, note: "done", at: Date.now() };
		return { ok: false, note: raw ? `exit ${raw}` : "failed", at: Date.now() };
	} catch {
		return { ok: false, note: "killed / crashed", at: Date.now() };
	}
}

async function sessionModes(): Promise<Map<string, string>> {
	const modes = new Map<string, string>();
	const r = await runTmux(["list-sessions", "-F", "#{session_name}\t#{@pi-sub-mode}"]);
	if (r.code !== 0) return modes;
	for (const line of r.stdout.split("\n").filter(Boolean)) {
		const [name, mode] = line.split("\t");
		if (name && mode) modes.set(name, mode);
	}
	return modes;
}

// ---------- polling ----------

async function captureAll(sessions: string[]): Promise<Map<string, string[]>> {
	const captured = new Map<string, string[]>();
	const results = await Promise.all(
		sessions.map(async (session) => ({ session, cap: await captureSubagentPane(session) })),
	);
	for (const { session, cap } of results) {
		// a session can end between the list and the capture; the next tick marks it finished
		if (cap.code === 0) captured.set(session, paneContent(cap.stdout));
	}
	return captured;
}

function ensurePolling(): void {
	if (!ctxRef || timer) return;
	timer = setInterval(() => void tick(), POLL_MS);
	void tick();
}

async function tick(): Promise<void> {
	const ctx = ctxRef;
	if (!ctx || ticking || !wantWidget) return;
	ticking = true;
	try {
		const live = await listSubagentSessions(ctx.sessionManager.getSessionId());
		const modes = live.length > 0 ? await sessionModes() : new Map<string, string>();
		const captured = await captureAll(live);
		for (const [session, content] of captured) {
			// keep the first-seen time so the timer shows the whole run, not the current tick
			rows.set(session, {
				session,
				mode: modes.get(session) ?? "task",
				activity: content[content.length - 1] ?? "",
				tail: content.slice(-TAIL_LINES),
				start: rows.get(session)?.start ?? Date.now(),
			});
		}
		const now = Date.now();
		for (const [session, row] of rows) {
			if (!live.includes(session) && !row.end) row.end = endState(session);
			if (row.end && now - row.end.at > LINGER_MS) rows.delete(session);
		}
		refresh();
	} catch {
		/* display only: a failed poll must never reach the main session */
	} finally {
		ticking = false;
	}
}

/** Install the widget while agents exist, drop it when the list is empty. */
function refresh(): void {
	const ctx = ctxRef;
	if (!ctx || !wantWidget) return; // a tick in flight when the session went away must not reinstall
	if (rows.size === 0) {
		if (installed) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			installed = false;
			widgetTui = undefined;
		}
		lastSig = "";
		return;
	}
	if (!installed) {
		// install once: setWidget disposes and rebuilds on every call, so later updates only ask for a render
		ctx.ui.setWidget(WIDGET_KEY, (tui) => {
			widgetTui = tui;
			return {
				render: (width: number) => renderList(width),
				invalidate: () => {},
				dispose: () => {
					widgetTui = undefined;
				},
				handleMouse: (event: TuiMouseEvent) => onWidgetMouse(event),
			};
		});
		installed = true;
	}
	const sig = [...rows.values()].map((r) => `${r.session}:${r.end?.note ?? r.activity}`).join("\n");
	if (sig !== lastSig) {
		lastSig = sig;
		widgetTui?.requestRender();
	}
}

// ---------- rendering ----------

function fmtDuration(ms: number): string {
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

function statusOf(row: AgentRow, theme: ExtensionContext["ui"]["theme"]): string {
	if (row.end) {
		return theme.fg("muted", `${row.end.note} · ran ${fmtDuration(row.end.at - row.start)}`);
	}
	const dur = theme.fg("dim", ` · ${fmtDuration(Date.now() - row.start)}`);
	return theme.fg("muted", (row.activity || "starting…") + dur);
}

// clicks only reach a component in fullscreen mode; otherwise the terminal keeps the mouse
function mouseAvailable(): boolean {
	return widgetTui?.mode === "fullscreen";
}

function renderList(width: number): string[] {
	const theme = ctxRef?.ui.theme;
	if (!theme) return [];
	const list = [...rows.values()];
	const expandedVar = expanded;
	const running = list.filter((r) => !r.end).length;
	const done = list.filter((r) => r.end?.ok).length;
	const failed = list.filter((r) => r.end && !r.end.ok).length;
	const counts = [`${running} running`, done ? `${done} done` : "", failed ? `${failed} failed` : ""]
		.filter(Boolean)
		.join(" · ");

	const click = mouseAvailable() ? " · click" : "";
	const hint = expanded
		? `click agent to open · title to collapse${click}`
		: `click to expand · again for detail${click}`;
	const out: string[] = [
		truncateToWidth(
			// amber title: the popup and the brief/reply entries use the same sub-agent color identity
			theme.fg("warning", `${expandedVar ? "▾" : "▸"} agents · ${counts}`) + theme.fg("dim", `  ${hint}`),
			width,
		),
	];
	hitRows = [];

	const shown = expandedVar ? list : list.slice(0, COLLAPSED_MAX);
	for (const row of shown) {
		const start = out.length;
		const text = statusOf(row, theme);
		// the mode emoji is the row marker; collapsed rows keep the name short so the activity reads
		const label = row.mode === "task" ? row.session : `${row.session} ${theme.fg("dim", row.mode)}`;
		const name = expandedVar ? label : truncateToWidth(label, 30, "…");
		out.push(
			truncateToWidth(
				`  ${MODE_EMOJI[row.mode] ?? "🛠️"} ${theme.fg("muted", name)} ${theme.fg("dim", "│")} ${text}`,
				width,
			),
		);
		if (expanded) {
			const tail = row.tail.length > 0 ? row.tail : ["(no output yet)"];
			for (const line of tail) {
				if (out.length - start > TAIL_LINES) break;
				out.push(truncateToWidth(`      ${theme.fg("dim", line)}`, width));
			}
		}
		hitRows.push({ session: row.session, start, end: out.length - 1 });
	}
	if (!expanded && list.length > COLLAPSED_MAX) {
		out.push(theme.fg("muted", `  … ${list.length - COLLAPSED_MAX} more`));
	}
	if (out.length > EXPANDED_MAX) {
		out.splice(EXPANDED_MAX, out.length, theme.fg("dim", "  … list cut off, /attach for the full screen"));
	}
	return out;
}

/** Fire and forget: the popup blocks until the user leaves it. */
function attachFromList(session: string): void {
	const ctx = ctxRef;
	if (!ctx) return;
	if (!overlayAvailable(ctx.mode)) {
		ctx.ui.notify(`Can't open an overlay here; run it yourself: ${manualAttachCmd(session)}`, "info");
		return;
	}
	void openAttach(session)
		.then((res) => {
			if (res.error) ctx.ui.notify(res.error, "error");
			else ctx.ui.notify(popupMsg(session, res.prefix ?? "Ctrl-b"), "info");
		})
		.catch(() => {
			/* display path: a failed popup must not break the session */
		});
}

function onWidgetMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
	if (event.type !== "click" || event.button !== "left") return undefined;
	if (event.clickCount !== undefined && event.clickCount > 1) return { handled: true }; // leave word selection to pi
	if (event.y === 0) {
		expanded = !expanded;
		return { handled: true };
	}
	const row = hitRows.find((r) => event.y >= r.start && event.y <= r.end);
	if (!row) return undefined;
	if (!expanded) {
		expanded = true;
		return { handled: true };
	}
	attachFromList(row.session);
	return { handled: true };
}

// ---------- lifecycle ----------

export function registerAgentWidgetEntry(pi: ExtensionAPI): void {
	pi.registerEntryRenderer(AGENT_WIDGET_ENTRY, (_entry, _options) => {
		wantWidget = true;
		ensurePolling();
		return { render: () => [], invalidate: () => {} };
	});
}

function appendAgentWidget(pi: ExtensionAPI): void {
	pi.appendEntry(AGENT_WIDGET_ENTRY, { note: "live sub-agent list widget" });
}

export function setupAgentWidget(pi: ExtensionAPI): void {
	onEvent(
		pi,
		"session_start",
		{
			where: "ui/agent-widget.ts:start polling",
			note: "Interactive TUI only: poll tmux once a second and mirror this conversation's sub-agents above the editor",
		},
		(_event: unknown, ctx: ExtensionContext) => {
			if (ctx.mode !== "tui") return; // print / json / rpc have no widget
			ctxRef = ctx;
			expanded = false;
			// a restored session already carries the marker, a fresh one gets it here
			if (hasWidgetMarker(ctx)) wantWidget = true;
			else appendAgentWidget(pi);
			if (wantWidget) ensurePolling();
		},
	);

	onEvent(
		pi,
		"session_shutdown",
		{
			where: "ui/agent-widget.ts:stop polling",
			note: "Drop the widget and the timer so nothing is left behind after quit / reload / session switch",
		},
		() => {
			if (timer) {
				clearInterval(timer);
				timer = undefined;
			}
			if (ctxRef && installed) ctxRef.ui.setWidget(WIDGET_KEY, undefined);
			installed = false;
			wantWidget = false;
			widgetTui = undefined;
			rows.clear();
			hitRows = [];
			lastSig = "";
			ctxRef = undefined;
		},
	);
}

function hasWidgetMarker(ctx: ExtensionContext): boolean {
	return ctx.sessionManager.getBranch().some((entry) => {
		const e = entry as { type?: string; customType?: string };
		return e.type === "custom" && e.customType === AGENT_WIDGET_ENTRY;
	});
}
