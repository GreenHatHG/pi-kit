import { spawn } from "node:child_process";

/** Dedicated socket: sub-agents never share the user's own tmux server. */
export const SOCKET = "pi-sub";

export function shQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function run(
	cmd: string,
	args: string[],
	onSpawn?: (proc: import("node:child_process").ChildProcess) => void,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const proc = spawn(cmd, args, {
			env: { ...process.env, TMUX: "" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		onSpawn?.(proc);
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		const readOutput = () => ({
			stdout: Buffer.concat(stdout).toString(),
			stderr: Buffer.concat(stderr).toString(),
		});
		proc.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
		proc.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		proc.on("close", (code) => resolve({ code: code ?? 1, ...readOutput() }));
		proc.on("error", (err) => {
			const output = readOutput();
			resolve({ code: 1, ...output, stderr: output.stderr || String(err) });
		});
	});
}

/** TMUX= clears the inherited value: with it set, tmux refuses the nested command. */
export function runTmux(
	args: string[],
	onSpawn?: (proc: import("node:child_process").ChildProcess) => void,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return run("tmux", ["-L", SOCKET, ...args], onSpawn);
}

/**
 * pi-sub is one socket shared by every main session, so list-sessions alone would show other
 * conversations' sub-agents. The owner id is written to a session option at launch and filtered here.
 */
export async function listSubagentSessions(parentSessionId: string): Promise<string[]> {
	if (!parentSessionId) return [];
	const r = await runTmux(["list-sessions", "-F", "#{session_name}\t#{@pi-sub-parent-session}"]);
	if (r.code !== 0) return [];
	return r.stdout
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			// the owner is the last field: splitting on the first tab would let a session name
			// containing a tab steal the owner and drop its own row
			const parts = line.split("\t");
			const owner = parts.pop();
			return { session: parts.join("\t").trim(), owner };
		})
		.filter(({ owner }) => owner === parentSessionId)
		.map(({ session }) => session)
		.filter(Boolean);
}

/** code !== 0 once the session is gone. */
export function captureSubagentPane(session: string): Promise<{ code: number; stdout: string; stderr: string }> {
	return runTmux(["capture-pane", "-p", "-t", session]);
}

export function killSubagentSession(session: string): Promise<{ code: number; stdout: string; stderr: string }> {
	return runTmux(["kill-session", "-t", session]);
}

function formatPrefixKey(raw: string): string {
	let s = raw.trim();
	if (!s) return "Ctrl-b";
	const mods: string[] = [];
	for (;;) {
		if (s.startsWith("C-")) {
			mods.push("Ctrl");
			s = s.slice(2);
		} else if (s.startsWith("M-")) {
			mods.push("Alt");
			s = s.slice(2);
		} else if (s.startsWith("S-")) {
			mods.push("Shift");
			s = s.slice(2);
		} else break;
	}
	if (mods.length === 0) return s;
	return [...mods, s].join("-");
}

/** -qv is what makes show-options print the bare value instead of `prefix C-b`. */
export async function subagentPrefixHint(): Promise<string> {
	const r = await runTmux(["show-options", "-gqv", "prefix"]);
	return formatPrefixKey(r.code === 0 ? r.stdout : "");
}

/**
 * bind-key is server-global on the pi-sub socket, so the detach is guarded by the owner option that
 * launch writes: a session without it keeps stock tmux behavior. Pane-area clicks stay unbound — the
 * sub-agent runs the pi TUI, which needs the mouse itself.
 */
const detachIfSub = `if -F '#{!=:#{@pi-sub-parent-session},}' 'detach-client' 'switch-client -t='`;
const STATUS_CLICK_DETACH: Array<[string, string, string]> = [
	// MouseDown1StatusRight is unbound by default: only the right-hand quit hint is claimed
	["-n", "MouseDown1StatusRight", detachIfSub],
];

/**
 * Amber status bar + "sub-agent" label: sub-sessions inherit the user's tmux.conf, so without this a
 * watched pane looks exactly like the user's own. Display options only — capture-pane never sees the
 * status line, so the widget's screen reads are unaffected. A failure just means no color.
 */
export async function styleSubagentSession(session: string): Promise<void> {
	const hint = await subagentPrefixHint();
	// status-* are session options, window-status-* are window options (-w)
	const sessionOpts: Array<[string, string]> = [
		["status", "on"],
		["status-style", "bg=colour235,fg=colour250"],
		["status-left-length", "30"],
		["status-left", "#[bg=colour214,fg=colour0,bold] sub-agent "],
		["status-right-length", "60"],
		[
			"status-right",
			`#[bg=colour235,fg=colour214,bold] click here to quit · #[bg=colour235,fg=colour240]popup · ${hint} d `,
		],
		["window-status-separator", "#[bg=colour235,fg=colour240]│"],
	];
	const windowOpts: Array<[string, string]> = [
		["window-status-style", "bg=colour235,fg=colour250"],
		["window-status-current-style", "bg=colour235,fg=colour214,bold"],
		["window-status-format", " #[fg=colour250]#W "],
		["window-status-current-format", " #[fg=colour214,bold]#W "],
	];
	const args: string[] = [];
	const push = (extra: string[], opt: string, value: string) => {
		if (args.length > 0) args.push(";");
		args.push("set-option", ...extra, "-t", session, opt, value);
	};
	for (const [opt, value] of sessionOpts) push([], opt, value);
	for (const [opt, value] of windowOpts) push(["-w"], opt, value);
	// re-binding per launch is idempotent and covers a freshly started server
	for (const [flags, key, cmd] of STATUS_CLICK_DETACH) {
		if (args.length > 0) args.push(";");
		args.push("bind-key", flags, key, cmd);
	}
	await runTmux(args);
}
