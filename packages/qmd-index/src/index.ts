import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { acquireLock, LOCK_PATH, releaseLock } from "./lock";
import { EMBED_TIMEOUT_MS, kitCommand, qmdCommand, runQmd, UPDATE_TIMEOUT_MS } from "./qmd";
import { stripAnsi, summarize, tail } from "./summarize";

export default function (pi: ExtensionAPI, options?: { lockPath?: string }): void {
	// Durable qmd invocation override from the shared piKit.qmdindex section (default: sandbox-aware).
	const prefix = kitCommand() ?? qmdCommand();
	// lockPath is a test seam only; real runs always share /tmp/qmd-index.lock.
	const lockPath = options?.lockPath ?? LOCK_PATH;
	pi.registerEntryRenderer("qmd-index", (entry, { expanded }, theme) => {
		const data = entry.data as { summary: string; output: string };
		if (!expanded) {
			return new Text(theme.fg("dim", `qmd index: ${data.summary}`));
		}
		return new Text(theme.fg("dim", data.output));
	});

	const dirty = new Set<string>();
	let running = false;
	let ctx: ExtensionContext | undefined;

	async function reportFailure(subcommand: "update" | "embed", output: string, files: string[]): Promise<void> {
		for (const file of files) dirty.add(file);
		const command = `qmd ${subcommand}`;
		const summary = `${command} failed`;
		let detail: string;
		try {
			const dir = await mkdtemp("/tmp/qmd-index-failure-");
			const path = join(dir, "output.log");
			await writeFile(path, `command: ${command}\n\n--- output ---\n${output}`, { mode: 0o600, flag: "wx" });
			detail = `Full output: ${path}`;
		} catch (error) {
			detail = `Could not save failure log: ${error instanceof Error ? error.message : String(error)}`;
			ctx?.ui?.notify?.(`qmd-index: ${summary}. ${detail}\nLast output: ${tail(output)}`, "error");
			pi.appendEntry("qmd-index", { summary, output: `${summary}. ${detail}` });
			return;
		}
		const message = `${summary}. ${detail}`;
		pi.appendEntry("qmd-index", { summary: message, output: message });
		ctx?.ui?.notify?.(`qmd-index: ${message}`, "error");
	}

	async function flush(): Promise<void> {
		if (running || dirty.size === 0) return;
		if (!acquireLock(lockPath)) return; // another agent is updating; retry next settle
		running = true;
		const files = [...dirty];
		dirty.clear();
		try {
			// inside try so a throw still hits finally's lock/running release
			ctx?.ui?.setStatus?.("qmd-index", "updating index…");
			const upd = await runQmd(["update"], UPDATE_TIMEOUT_MS, prefix);
			if (!upd.ok) {
				await reportFailure("update", upd.output, files);
				return;
			}
			const emb = await runQmd(["embed"], EMBED_TIMEOUT_MS, prefix);
			if (!emb.ok) {
				await reportFailure("embed", emb.output, files);
				return;
			}
			pi.appendEntry("qmd-index", {
				summary: summarize(upd.output + emb.output),
				output: `${stripAnsi(upd.output).trim()}\n${stripAnsi(emb.output).trim()}`,
			});
		} catch (err) {
			// re-queue so the next settle retries
			for (const f of files) dirty.add(f);
			ctx?.ui?.notify?.(`qmd-index: ${err instanceof Error ? err.message : String(err)}`, "error");
		} finally {
			running = false;
			releaseLock(lockPath);
			ctx?.ui?.setStatus?.("qmd-index", undefined);
		}
	}

	pi.on("tool_call", async (event) => {
		if (event.toolName === "write" || event.toolName === "edit") {
			const path = (event.input as { path?: string }).path;
			if (typeof path === "string") dirty.add(path);
		}
	});

	// pi fires agent_settled only when no retry/compaction/queued follow-up remains,
	// so the flush never runs mid-work. Fire-and-forget: awaiting here keeps pi's
	// _isEmittingAgentSettled true, which defers every user prompt until qmd finishes
	// (up to 8 min) — the UI looks exclusively locked with "updating index…".
	pi.on("agent_settled", (_event, context) => {
		ctx = context;
		void flush();
	});

	pi.on("session_shutdown", async (_event, context) => {
		ctx = context;
		await flush();
	});
}
