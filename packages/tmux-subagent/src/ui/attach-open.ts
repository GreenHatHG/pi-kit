/**
 * Attach mechanics shared by /attach and the agent list. Popup keys go straight to the inner tmux, so
 * its prefix works: prefix d detaches only the overlay, and -E closes the popup when attach exits.
 * Ctrl-c and Esc are typed into the inner pane, so the hint has to name the real quit key.
 * display-popup -E blocks until the popup closes, hence spawn + unref instead of await. Needs tmux 3.3+.
 */
import { spawn } from "node:child_process";
import { run, SOCKET, shQuote, subagentPrefixHint } from "../core/tmux";

/**
 * Popups are per-client, so with several terminals attached the right one must be picked: match by the
 * $TMUX session id (field 2 is the server pid, not the client pid), else the most active client.
 */
async function resolveClientTty(socketPath: string): Promise<string | undefined> {
	const sid = process.env.TMUX?.split(",")[2]?.trim();
	const want = sid ? (sid.startsWith("$") ? sid : `$${sid}`) : undefined;
	const clients = await run("tmux", [
		"-S",
		socketPath,
		"list-clients",
		"-F",
		"#{client_tty}\t#{client_session}\t#{client_activity}",
	]);
	if (clients.code !== 0) return undefined;
	const rows = clients.stdout
		.split("\n")
		.filter(Boolean)
		.map((l) => l.split("\t"));
	if (want) {
		const sessions = await run("tmux", ["-S", socketPath, "list-sessions", "-F", "#{session_id}\t#{session_name}"]);
		const name = sessions.stdout
			.split("\n")
			.filter(Boolean)
			.map((l) => l.split("\t"))
			.find(([id]) => id === want)?.[1];
		const matching = rows.filter(([, s]) => s === name);
		if (matching.length > 0) {
			matching.sort((a, b) => Number(b[2]) - Number(a[2]));
			return matching[0]?.[0];
		}
	}
	rows.sort((a, b) => Number(b[2]) - Number(a[2]));
	return rows[0]?.[0];
}

/** Overlay open result: non-empty error = failure; on success it carries the prefix text. */
interface AttachResult {
	error?: string;
	prefix?: string;
}

/** Open an overlay attached to a sub-agent session. */
export async function openAttach(session: string): Promise<AttachResult> {
	const socketPath = process.env.TMUX?.split(",")[0];
	if (!socketPath) return { error: "Not inside tmux ($TMUX is empty), can't open an overlay." };

	// a popup needs an attached client to appear on
	const tty = await resolveClientTty(socketPath);
	if (!tty) return { error: "No attached tmux client found, so there is nowhere to show the overlay." };
	const prefix = await subagentPrefixHint();
	void dimMainPane(socketPath, tty);
	const args = ["-S", socketPath, "display-popup", "-c", tty];
	// tmux -T can only render a text-width pill, so the identity is pill + solid frame; bg=default outside
	// the pill keeps the border style from bleeding behind the title text
	args.push(
		"-E",
		"-w",
		"90%",
		"-h",
		"90%",
		"-b",
		"rounded",
		"-S",
		"fg=colour214,bg=default",
		"-T",
		`#[align=left]#[bg=colour214,fg=colour0,bold] ● ${session} #[align=right]#[bg=default,fg=colour240]${prefix} d / click here to quit `,
		`TMUX= tmux -L ${SOCKET} attach -t ${shQuote(session)}`,
	);

	// brief wait after spawn: a stale tty or an old tmux answers here, and reporting only the exit code
	// would hide tmux's own message
	const child = spawn("tmux", args, {
		env: { ...process.env, TMUX: "" },
		stdio: ["ignore", "ignore", "pipe"],
		detached: true,
	});
	let stderr = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const error = await new Promise<string | undefined>((resolve) => {
		const timer = setTimeout(() => resolve(undefined), 700);
		child.once("error", () => {
			clearTimeout(timer);
			resolve("Could not start the tmux overlay (spawn tmux failed).");
		});
		child.once("exit", (code) => {
			if (code !== 0) {
				clearTimeout(timer);
				resolve(`Could not open the overlay (tmux exit ${code}): ${stderr.trim() || "needs tmux >= 3.3"}`);
			}
		});
	});
	child.on("error", () => {
		/* a post-spawn error is rare and display-only */
	});
	// the spawned tmux exits exactly when the popup closes: that is when to undo the dim
	child.once("exit", () => restoreMainPane(socketPath, tty));
	child.unref();
	return error ? { error } : { prefix };
}

const DIM_STYLE = "bg=default,fg=colour239,dim";
/**
 * Dim the client's current window so the popup pops. window-style is per-window and the popup draws its
 * own layer, so it is untouched; the previous value is stashed in a session option. Failure is fine —
 * the popup simply opens without the dim.
 */
async function dimMainPane(socketPath: string, tty: string): Promise<void> {
	try {
		const win = await run("tmux", ["-S", socketPath, "display-message", "-p", "-c", tty, "#{window_id}"]);
		if (win.code !== 0 || !win.stdout.trim()) return;
		const id = win.stdout.trim();
		const old = await run("tmux", ["-S", socketPath, "show-options", "-w", "-v", "-t", id, "window-style"]);
		await run("tmux", [
			"-S",
			socketPath,
			"set-option",
			"-w",
			"-t",
			id,
			"@pi-sub-dim-saved",
			old.stdout.trim() || "default",
		]);
		// tmux 3.6a accepts only the boolean dim attribute (dim=NN is master-only), and whether it visibly
		// dims colored cells depends on the terminal, so this is a best-effort bonus
		await run("tmux", ["-S", socketPath, "set-option", "-w", "-t", id, "window-style", DIM_STYLE]);
	} catch {
		/* display nicety only */
	}
}

function restoreMainPane(socketPath: string, tty: string): void {
	void (async () => {
		try {
			const win = await run("tmux", ["-S", socketPath, "display-message", "-p", "-c", tty, "#{window_id}"]);
			if (win.code !== 0 || !win.stdout.trim()) return;
			const id = win.stdout.trim();
			const saved = await run("tmux", ["-S", socketPath, "show-options", "-w", "-v", "-t", id, "@pi-sub-dim-saved"]);
			const style = saved.stdout.trim() || "default";
			if (style === "default") {
				await run("tmux", ["-S", socketPath, "set-option", "-w", "-u", "-t", id, "window-style"]);
			} else {
				await run("tmux", ["-S", socketPath, "set-option", "-w", "-t", id, "window-style", style]);
			}
			await run("tmux", ["-S", socketPath, "set-option", "-w", "-u", "-t", id, "@pi-sub-dim-saved"]);
		} catch {
			/* best effort */
		}
	})();
}

export function overlayAvailable(mode: string): boolean {
	return mode === "tui" && !!process.env.TMUX?.split(",")[0];
}

export function manualAttachCmd(session?: string): string {
	return `tmux -L ${SOCKET} attach -t ${session ?? "<session-name>"}`;
}

export function popupMsg(name: string, prefix: string): string {
	return `Attached to ${name} in an overlay. To quit: ${prefix} d or a click on the bottom-right "click here to quit" hint (only detaches the overlay; the sub-agent keeps running). Note Ctrl-c is not quit — it goes into the sub-agent; scroll / ${prefix} [ to look back (normal attach: ${prefix} x / & / : really kills the session, and typing goes into the pane).`;
}
