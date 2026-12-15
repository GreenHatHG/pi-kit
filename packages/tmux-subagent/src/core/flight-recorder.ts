/**
 * Sub-agent death recorder: appends signals, crashes and exits so a silent exit=0 leaves a trace. Off
 * unless the launcher passed --pi-kit-debug, so a real session installs no listeners.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { flagValue, PANE_FLAGS } from "./pane";

function logPath(): string | undefined {
	return flagValue(PANE_FLAGS.debugLog)?.trim() || undefined;
}

/** appendFileSync, not async: after "exit" the process gets no more event-loop turns. */
function record(line: string): void {
	const path = logPath();
	if (!path) return;
	try {
		appendFileSync(path, `${new Date().toISOString()} ${line}\n`);
	} catch {
		/* diagnostics must never break the sub-agent */
	}
}

export function setupFlightRecorder(): void {
	const path = logPath();
	if (!path) return;

	// prepend: pi's own SIGTERM/SIGHUP handler exits(0) and would otherwise swallow the signal.
	// Registering a listener also cancels the default terminate-on-signal, so if nobody else exits we
	// force the default code ourselves from a macrotask (later in this dispatch, after every listener).
	for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
		process.prependListener(signal, () => {
			record(`signal ${signal} received`);
			// /proc is Linux-only; the parent state is what separates pty teardown (parent gone) from a
			// targeted kill (parent alive). Node cannot see the sender pid.
			try {
				const stat = readFileSync("/proc/self/stat", "utf8");
				const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				const ppid = Number(fields[1]);
				let parentState = "gone";
				try {
					parentState = readFileSync(`/proc/${ppid}/stat`, "utf8").split(") ")[1]?.split(" ")[0] ?? "gone";
				} catch {}
				record(`  ppid=${ppid} parentState=${parentState} pgrp=${fields[2]} tty=${fields[6]}`);
			} catch {}
			setTimeout(() => {
				record(`no handler terminated the process after ${signal}; exiting with the default code`);
				process.exit(process.exitCode ?? (signal === "SIGINT" ? 130 : 143));
			}, 0);
		});
	}

	// "process exit code=0" with no signal line above it = the event loop drained on its own
	process.on("exit", (code) => {
		record(`process exit code=${code}`);
	});

	// crashes exit 1/129 (not the confusing 0); the line gives the why without a jsonl dig
	process.on("uncaughtException", (err) => {
		record(`uncaughtException: ${err?.message ?? err}`);
	});
	process.on("unhandledRejection", (reason) => {
		record(`unhandledRejection: ${reason}`);
	});

	// separates "the recorder was off" from "the log went missing some other way"
	record("recorder installed");
}
