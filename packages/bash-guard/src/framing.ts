/**
 * The two texts injected once per session: the output-discipline hint (so the model writes bounded
 * output up front) and the read-only fence notice. Both are append-only edits at the tail of
 * history, so they cost no prompt-cache rebuild — the reason `systemPrompt` is left alone.
 */

import { describeLimit } from "./analyze";
import type { GuardConfig } from "./config";

/** The output-discipline text injected at session start. */
export function buildDisciplineText(cfg: GuardConfig): string {
	const exhaustLimit = describeLimit({ maxBytes: cfg.maxBytes });
	const payloadLimit = describeLimit({ maxBytes: cfg.payloadMaxBytes });
	const timeoutLine =
		"Search commands (`find`, any `grep`, `rg`, `du`, `tree`) are capped at 5 minutes (300 seconds) automatically; " +
		"scans rooted at `$HOME`, `/`, or a system directory like `/etc` are blocked before they run. " +
		"Everything else runs with no timeout guard — pass an explicit `timeout` for anything that can hang (log follow, foreground servers).";
	return [
		"[BASH OUTPUT DISCIPLINE]",
		`An extension guards shell output. Search/listing/dump commands (e.g. \`rg\`, recursive \`grep\`, \`find\`, \`ls -R\`, ` +
			`\`env\`, \`ps\`, \`git log\`) are capped at ${exhaustLimit}; other commands are capped at ${payloadLimit}. ` +
			"Above the cap, the result is replaced with a short preview, the error/warning lines, and a path to the full output. " +
			"Guarded results are marked `[BASH OUTPUT GUARD]`. Treat it as a nudge to rewrite the command, or to read the file, not as a failure.",
		"",
		"Bound output before you run:",
		"- Content search: use the `grep` tool (`limit` caps matches; it respects .gitignore). In bash, `rg -l` lists matching files only, `-c` counts per file, `-m 5` caps matches per file. Never scan a huge tree unbounded.",
		"- Read files: use the `read` tool with offset/limit. For spot checks use `sed -n '1,80p' <file>` or `head -n 80 <file>` — not `cat`.",
		"- Long-line files (session `.jsonl`, minified `dist/bundle`): a line cap is not a byte cap — one line can be several KB. Bound bytes too: `| cut -c1-200 | head -40` or `| head -c 3000`.",
		"- Logs/lists: `tail -n 50`, `git log --oneline -n 20`, `git diff --stat`, `ls | head`.",
		"- Aggregate first: `| wc -l`, `| sort | uniq -c`, `-q`/`--quiet`/`-s`. Write big output to a file, then read/grep it selectively.",
		"",
		timeoutLine,
	].join("\n");
}

/** The read-only fence notice, injected whenever a fence mode is active (independent of the hint switch). */
export function buildFenceText(): string {
	return [
		"[READ-ONLY SESSION] This session is fenced to read-only bash: every command is checked before it runs, and " +
			"anything that writes, deletes, installs, builds, tests, or reaches the network is blocked with a " +
			"`[BASH READ-ONLY FENCE]` reason (the reason names the way out). Read files with the `read` tool; use the recall CLI " +
			"for session history; keep shell checks to bounded, read-only commands (`rg -l`, `sed -n`, `head`, `tail`, `wc`, " +
			"`git log/show/diff`, `tmux capture-pane`). Redirects that discard a stream (`2>/dev/null`, `2>&1`) are fine — " +
			"writing to a real file is not. A few things that look harmless are blocked on purpose: anything that hands " +
			"the command to another program (a wrapper like `sudo`/`env`, `rg --pre`, `find -exec`, an interpreter), and " +
			"`enclave`/`unboxexec` (a sandbox privilege channel, not a read-only command).",
	].join("\n");
}
