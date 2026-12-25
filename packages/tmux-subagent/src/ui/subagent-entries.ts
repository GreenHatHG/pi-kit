/**
 * TUI-only display of sub-agent briefs and replies (main session), shared by all three tools. Imports
 * neither launch/ nor tools/, so run-result fields are described by a local minimal shape.
 */
import { existsSync, readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Markdown, MouseRegion, Text } from "@earendil-works/pi-tui";
import { runTmux } from "../core/tmux";
import type { SubagentDisplay } from "../modes/types";

/** New entry type names (shared by the three modes). */
const SUBAGENT_BRIEF_ENTRY = "pi-subagent-brief";
const SUBAGENT_REPLY_ENTRY = "pi-subagent-reply";

/** Advisor-era entry types: pi renders an unregistered customType as nothing, so old sessions need these renderers. */
const LEGACY_ENTRY_TYPES = ["pi-advisor-brief", "pi-advisor-reply"];

/** Display-related fields of LaunchResult (minimal shape). */
interface SubagentLaunchInfo {
	brief?: string;
	session?: string;
	artifactPath?: string;
	detailsPath?: string;
	exitFile?: string;
	done?: string;
	logPath?: string;
}

interface SubagentEntryData {
	label: string;
	body: string;
	note?: string;
}

type EntryTheme = Parameters<Parameters<ExtensionAPI["registerEntryRenderer"]>[1]>[2];

/** Amber dot + amber title are the sub-agent channel, kept apart from the main agent's tool titles. */
function buildSubagentEntryContent(
	d: Partial<SubagentEntryData>,
	fallback: string,
	expanded: boolean,
	theme: EntryTheme,
): Component {
	const body = d.body ?? "";
	if (!expanded) {
		const lines = body ? body.split("\n") : [];
		const note = d.note ? ` · ${d.note}` : "";
		return new Text(
			`${theme.fg("warning", "● ")} ${theme.fg("warning", theme.bold(d.label ?? fallback))} ${theme.fg("muted", `· ${lines.length} lines${note}, click to expand`)}`,
			1,
			0,
		);
	}
	const c = new Container();
	c.addChild(
		new Text(
			`${theme.fg("warning", "● ")} ${theme.fg("warning", theme.bold(`▾ ${d.label ?? fallback}`))} ${theme.fg("muted", "· click to collapse")}`,
			1,
			0,
		),
	);
	if (d.note) c.addChild(new Text(theme.fg("dim", d.note), 1, 0));
	c.addChild(new Markdown(body || "(empty)", 1, 0, getMarkdownTheme()));
	return c;
}

/**
 * Collapsed by default; ctrl+o expands globally, and in fullscreen a left click expands in place.
 * The click state is per entry because a ctrl+o rebuild replaces the component and resets it (pi's own
 * tool/thinking blocks behave the same).
 */
function renderSubagentEntry(
	entry: { data?: unknown; customType?: string },
	options: { expanded: boolean },
	theme: EntryTheme,
) {
	const d = (entry.data ?? {}) as Partial<SubagentEntryData>;
	const fallback = entry.customType && LEGACY_ENTRY_TYPES.includes(entry.customType) ? "advisor" : "subagent";
	let expanded = options.expanded;
	let cache: { width: number; expanded: boolean; lines: string[] } | undefined;
	// MouseRegion.child is read-only, so the content component reads `expanded` from this closure:
	// a click flips the flag and drops the cache, and the next render builds new lines
	const content: Component = {
		render(width) {
			if (!cache || cache.width !== width || cache.expanded !== expanded) {
				cache = { width, expanded, lines: buildSubagentEntryContent(d, fallback, expanded, theme).render(width) };
			}
			return cache.lines;
		},
		invalidate() {
			cache = undefined;
		},
	};
	return new MouseRegion(content, (event) => {
		if (event.type !== "click" || event.button !== "left") return undefined;
		// double/triple click on a word belongs to pi's word/line selection
		if (event.clickCount !== undefined && event.clickCount > 1) return { handled: true };
		expanded = !expanded;
		cache = undefined;
		return { handled: true };
	});
}

export function registerSubagentEntryRenderers(pi: ExtensionAPI): void {
	pi.registerEntryRenderer(SUBAGENT_BRIEF_ENTRY, renderSubagentEntry);
	pi.registerEntryRenderer(SUBAGENT_REPLY_ENTRY, renderSubagentEntry);
	for (const legacy of LEGACY_ENTRY_TYPES) pi.registerEntryRenderer(legacy, renderSubagentEntry);
}

export function showSubagentBrief(pi: ExtensionAPI, r: SubagentLaunchInfo, display: SubagentDisplay): void {
	if (r.brief) pi.appendEntry(SUBAGENT_BRIEF_ENTRY, { label: display.briefLabel, body: r.brief });
}

export function watchSubagentReply(pi: ExtensionAPI, r: SubagentLaunchInfo, display: SubagentDisplay): void {
	if (r.session && r.artifactPath && r.exitFile && r.done) {
		void watchSubagentResult(pi, {
			session: r.session,
			artifactPath: r.artifactPath,
			...(r.detailsPath ? { detailsPath: r.detailsPath } : {}),
			exitFile: r.exitFile,
			done: r.done,
			logPath: r.logPath ?? "",
			label: display.replyLabel,
		}).catch(() => {}); // display-only bonus: a readFileSync TOCTOU must stay quiet
	}
}

function failureLog(logPath: string): string {
	if (!logPath || !existsSync(logPath)) return "(no stderr log — old pane commands did not redirect stderr)";
	const lines = readFileSync(logPath, "utf8").split("\n");
	return ["## sub-agent stderr (last 30 lines)", "```", ...lines.slice(-30), "```"].join("\n");
}

/**
 * Event-driven wait, then push result.md into the TUI. Exit file already there -> read now; otherwise
 * block on wait-for (zero tokens) raced against a per-round fallback, and after a timeout kill the
 * hanging client and ask has-session: still there = not done, gone = finished with a missed signal.
 *
 * Known gaps: a signal landing between the loop-head check and the wait-for is not replayed to a late
 * waiter, so that round sleeps out and the has-session branch decides; and quitting the session stops
 * this JS (it never blocks process exit) while the tmux client stays an orphan until a signal or the
 * server dies.
 */
// shorter than the LLM-facing suggestion on purpose: a lost signal shows up sooner here
const WATCH_ROUND_TIMEOUT = 600_000;
const WATCH_TOTAL_LIMIT = 6 * 3600_000;
async function watchSubagentResult(
	pi: ExtensionAPI,
	opts: {
		session: string;
		artifactPath: string;
		detailsPath?: string;
		exitFile: string;
		done: string;
		logPath: string;
		/** Reply entry label (data.label, shown when rendered). */
		label: string;
	},
): Promise<void> {
	const { session, artifactPath, detailsPath, exitFile, done, logPath, label } = opts;
	const started = Date.now();
	while (Date.now() - started < WATCH_TOTAL_LIMIT) {
		if (existsSync(exitFile)) break;
		// a wait-for signal wakes every waiter on the same channel and does not interfere with the main agent's bash wait-for
		let waiter: import("node:child_process").ChildProcess | undefined;
		const signal = runTmux(["wait-for", done], (proc) => {
			waiter = proc;
			// proc.unref cannot release the stdio pipe handles, and a held pipe would keep the process alive
			// after the user quits; the cost is an orphaned tmux client
			proc.unref?.();
			(proc.stdout as import("node:net").Socket | null)?.unref?.();
			(proc.stderr as import("node:net").Socket | null)?.unref?.();
		});
		let fired = false;
		const timeout = new Promise<undefined>((resolve) => {
			const t = setTimeout(() => {
				fired = true;
				resolve(undefined);
			}, WATCH_ROUND_TIMEOUT);
			t.unref?.();
		});
		// a dead tmux server wakes wait-for with code 0 as if a signal arrived, so an error exit must also
		// reach the decide branch, else this spins to the 6h cap
		const r = await Promise.race([signal, timeout]);
		if (!fired && r && r.code === 0) continue; // signal came first: loop back to read exit and decide
		waiter?.kill(); // timeout or wait-for exited with an error: kill the hanging client
		const has = await runTmux(["has-session", "-t", session]);
		if (has.code === 0) continue; // session still there = not done, go another round
		// session gone = finished but the signal was missed: a missing exit means abnormal exit
		if (!existsSync(exitFile)) {
			pi.appendEntry(SUBAGENT_REPLY_ENTRY, {
				label,
				body: existsSync(artifactPath) ? readFileSync(artifactPath, "utf8") : failureLog(logPath),
				note: `Session ended but exit is missing (abnormal exit / killed, or tmux server unavailable); the reply may be incomplete · ${artifactPath}`,
			});
			return;
		}
	}
	// loop exit = the exit file appeared (normal path) or the total cap was hit (all hooks failed)
	if (existsSync(exitFile)) {
		const code = readFileSync(exitFile, "utf8").trim();
		const ok = code === "0";
		pi.appendEntry(SUBAGENT_REPLY_ENTRY, {
			label,
			body: existsSync(artifactPath) && ok ? readFileSync(artifactPath, "utf8") : failureLog(logPath),
			note: ok
				? `exit 0 · ${artifactPath}${detailsPath ? ` · details: ${detailsPath}` : ""}`
				: `exit ${code || "missing"} (abnormal exit) · ${artifactPath}`,
		});
		return;
	}
	pi.appendEntry(SUBAGENT_REPLY_ENTRY, {
		label,
		body: "",
		note: `Wait timed out (not done after 6 hours), no reply produced. Deliverable path: ${artifactPath}`,
	});
}
