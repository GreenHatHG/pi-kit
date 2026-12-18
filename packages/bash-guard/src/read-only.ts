/**
 * Read-only command fence: judge a shell command as "fine for a read-only session" or not.
 *
 * Used when --pi-kit-bash-guard-mode=advisor (the advisor sub-agent is there to judge, not to work).
 * The rule is deny-by-default on purpose. A denylist would need to know every way a command can
 * write or reach the network, and one miss turns the fence into decoration; an allowlist fails
 * loudly instead (an over-strict rule costs one turn, a hole costs the whole point).
 *
 * Splitting the command reuses the quote-aware shell parsers (`shell-parse.ts`, `substitution.ts`),
 * so `rg "a|b" .` stays one segment and `git log --format='%s'` keeps its quotes.
 *
 * Where the input comes from: the --pi-kit-bash-guard-mode CLI flag (read from argv only, never
 * persisted — the mode belongs to the process, not to a resumable session like the byte limits do;
 * and unlike env it does not leak into child processes the fenced session starts). Note the fence only
 * matches literal command names: it does not expand `${VAR}` or aliases, so a poisoned environment
 * is outside what it can see.
 */

import type { ReadOnlyVerdict } from "./readonly-rules";
import {
	DANGEROUS_ANYWHERE,
	EXEC_OR_WRITE_FLAGS,
	FLAG_GATED_COMMANDS,
	GIT_GLOBAL_VALUE_FLAGS,
	GIT_PAGER_FLAGS,
	GIT_READ_SUBCOMMANDS,
	LONG_RUNNING_FLAGS,
	NEVER_ALLOWED,
	PER_COMMAND_WRITE_FLAGS,
	PLAIN_COMMANDS,
	SHELL_CONTROL_FLOW,
	SHELL_READ_ONLY,
	TIMEOUT_VALUE_FLAGS,
	TMUX_GLOBAL_VALUE_FLAGS,
	TMUX_READ_SUBCOMMANDS,
	WRAPPER_COMMANDS,
	XARGS_OPENS_FILE,
	XARGS_SAFE_NO_VALUE,
	XARGS_VALUE_FLAGS,
} from "./readonly-rules";
import { firstWritingRedirect, maskDiscardRedirects, scanRaw, writeRedirectAdvice } from "./readonly-syntax";
import { ASSIGNMENT, basename, splitSegments, tokenizeSegment } from "./shell-parse";
import { splitCommandSubstitutions } from "./substitution";

/** CLI flag that switches a process into a fenced mode. Set by the pane launcher for advisor panes. */
export const MODE_FLAG = "pi-kit-bash-guard-mode";

/** Mode value meaning "bash must be read-only". */
export const READ_ONLY_MODE = "advisor";

/**
 * Read the fence mode for this process. undefined = no fence, a string = fence (an unknown value
 * fails closed: a typo in the injection must not silently hand out a full bash).
 */
/** Flag value -> fence mode: trimmed, empty means unset. Unknown values fail closed at the call site. */
export function flagMode(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const mode = value.trim();
	return mode === "" ? undefined : mode;
}

/** `timeout [flags] <duration> <command...>` -> the inner command, or undefined if it doesn't parse. */
function unwrapTimeout(tokens: string[]): string[] | undefined {
	for (let i = 1; i < tokens.length; i++) {
		const t = tokens[i] ?? "";
		if (t === "--") return tokens.slice(i + 1);
		if (TIMEOUT_VALUE_FLAGS.has(t)) {
			i++;
			continue;
		}
		if (t.startsWith("-")) continue;
		// First bare token is the duration; everything after it is the command
		return tokens.slice(i + 1);
	}
	return undefined;
}

/** True when a non-flag token survives, i.e. the command is being told to set something. */
function setsState(tokens: string[], flags: { setterFlags: Set<string>; valueFlags: Set<string> }): boolean {
	for (let i = 1; i < tokens.length; i++) {
		const token = tokens[i] ?? "";
		if (token === "--") return i + 1 < tokens.length;
		const name = flagNameOf(token);
		if (flags.setterFlags.has(name)) return true;
		if (flags.valueFlags.has(token)) {
			i++; // the value belongs to the flag, whatever it looks like
			continue;
		}
		if (token.startsWith("+")) continue; // `date +%s`: an output format, not an operand
		if (token.startsWith("-") && token.length > 1) continue;
		return true;
	}
	return false;
}

/** The first token after the command word, skipping global flags (and their values). */
function subcommandOf(tokens: string[], valueFlags: Set<string>): string | undefined {
	for (let i = 1; i < tokens.length; i++) {
		const t = tokens[i] ?? "";
		if (t === "--") return tokens[i + 1];
		if (valueFlags.has(t)) {
			i++;
			continue;
		}
		if (t.startsWith("-")) continue;
		return t;
	}
	return undefined;
}

/** `sed -i` edits in place, so a plain `sed` is only safe without it. */
function sedIsReadOnly(tokens: string[]): boolean {
	return !tokens.some((t) => t === "-i" || t.startsWith("-i") || t === "--in-place" || t.startsWith("--in-place"));
}

function flagNameOf(token: string): string {
	return token.split("=", 1)[0] ?? "";
}

/** True when the command line carries a flag that writes a file or runs another program. */
function hasDangerousFlag(tokens: string[], extra: Set<string> = new Set()): boolean {
	return tokens.some((t) => {
		const name = flagNameOf(t);
		return name.startsWith("-") && (extra.has(name) || EXEC_OR_WRITE_FLAGS.has(name));
	});
}

function deny(reason: string): ReadOnlyVerdict {
	return { ok: false, reason };
}

/**
 * Judge one command. `ok` means every segment is a read-only command.
 *
 * Command substitutions (`$(...)`, backticks) are pulled out first: leaving them in the text makes
 * `sed -n "$(grep -n x f | cut -d: -f1)p" f` split on the pipe *inside* the substitution, and the
 * trailing `p" f` then reads as an unknown command. The substitution's own inner commands are judged
 * separately, so removing them from the outer text loses no coverage.
 */
export function judgeReadOnlyCommand(command: string): ReadOnlyVerdict {
	if (command.trim() === "") return { ok: true };
	if (scanRaw(command).unbalanced) {
		return deny("the command has an unclosed quote, so it cannot be checked; fix the quoting and retry.");
	}

	const { text, nested } = splitCommandSubstitutions(command);
	for (const inner of nested) {
		const verdict = judgeReadOnlyCommand(inner);
		if (!verdict.ok) {
			return deny(`a command substitution runs \`${inner.trim().slice(0, 60)}\`, which is denied: ${verdict.reason}`);
		}
	}
	// Everything the substitutions left behind, plus the outer command: judged once, on the full text,
	// so `echo x > f` and `... 2>/tmp/x` are still writes.
	const writing = firstWritingRedirect(text);
	if (writing) {
		return deny(writeRedirectAdvice(writing));
	}

	const segments = splitSegments(maskDiscardRedirects(text));
	for (const segment of segments) {
		const tokens = tokenizeSegment(segment);
		// Leading assignments are skipped one by one, so `A=1 B=2 rg x` still resolves to `rg`.
		while (tokens.length > 0 && ASSIGNMENT.test(tokens[0] ?? "")) tokens.shift();
		// `timeout` is just a bound on the run, so judge what it wraps
		if (tokens.length > 0 && basename(tokens[0] ?? "") === "timeout") {
			const inner = unwrapTimeout(tokens);
			if (!inner || inner.length === 0) {
				return deny("`timeout` must wrap a command; a bare `timeout` is not useful here and cannot be checked.");
			}
			tokens.splice(0, tokens.length, ...inner);
		}
		if (tokens.length === 0) continue;
		const head = basename(tokens[0] ?? "");

		if (SHELL_READ_ONLY.has(head)) {
			// `cd` writes the two pseudo-vars below; anything else here only prints or picks a branch
			if (tokens.some((t) => t.startsWith("OLDPWD=") || t.startsWith("PWD="))) {
				return deny(`\`${head}\` with a directory assignment is not a plain read; run it without the assignment.`);
			}
			continue;
		}

		if (head === "xargs") {
			// xargs is the one wrapper that cannot be skipped: `rg -l ... | xargs wc -l` is a real
			// read-only idiom. Only the callee's own reading matters, so it is judged as a command.
			//
			// Unknown flags are denied instead of skipped: an xargs flag changes *what it runs and with
			// which argv* (`-a` takes the items from a file instead of stdin; GNU's default-of-one-call
			// on empty input is the same class of surprise), so a flag this code has not seen is a flag
			// whose effect it cannot account for. Fail closed and name it.
			let i = 1;
			let callee: string[] | undefined;
			while (i < tokens.length) {
				const token = tokens[i] ?? "";
				if (token === "--") {
					callee = tokens.slice(i + 1);
					break;
				}
				if (token.startsWith("-") && token.length > 1) {
					const name = flagNameOf(token);
					const short = token.slice(0, 2);
					// Attached values count: `-alist.txt` is `-a list.txt`, and matching only bare `-a` used
					// to let it through as an "unknown flag" that got silently skipped.
					if ((short === "-a" || XARGS_OPENS_FILE.has(name)) && name !== "--arg-file") {
						return deny(
							"`xargs -a <file>` reads its items from a file, which this session does not follow; pipe them in instead.",
						);
					}
					if (XARGS_OPENS_FILE.has(name)) {
						return deny(
							"`xargs --arg-file` reads its items from a file, which this session does not follow; pipe them in instead.",
						);
					}
					// A value-taking flag may carry its value attached (`-n1`, `-I{}`, `-d,`), so only the
					// two-character head has to match. A no-value flag must match the whole token: `-0foo`
					// looks like `-0` to a prefix match, but xargs would read `foo` as the command.
					const valueFlag = XARGS_VALUE_FLAGS.has(name) || (short !== name && XARGS_VALUE_FLAGS.has(short));
					if (!valueFlag && !XARGS_SAFE_NO_VALUE.has(token)) {
						return deny(
							`\`xargs ${token}\` is not a flag this read-only session knows; it changes what xargs runs, so it cannot be checked. Drop it and pipe the input in.`,
						);
					}
					// Skip the value too when it is a separate token; an attached form needs nothing
					if (valueFlag && !token.includes("=") && token.length === name.length && short === name) i++;
					i++;
					continue;
				}
				callee = tokens.slice(i);
				break;
			}
			if (!callee || callee.length === 0) {
				return deny("`xargs` must name a command to run; a bare `xargs` cannot be checked.");
			}
			const verdict = judgeReadOnlyCommand(callee.join(" "));
			if (!verdict.ok) return deny(`\`xargs\` would run a denied command: ${verdict.reason}`);
			continue;
		}

		if (SHELL_CONTROL_FLOW.has(head)) {
			return deny(
				`\`${head}\` is shell control flow. This session judges single commands, and a loop body is split off before it can be checked, so the whole construct is refused rather than half-checked. Run the body command on its own.`,
			);
		}

		if (WRAPPER_COMMANDS.has(head)) {
			return deny(`\`${head}\` hands the command to another program, which this read-only session forbids.`);
		}

		if (NEVER_ALLOWED.has(head)) {
			return deny(
				`\`${head}\` can never run in this read-only session. Use the read tool for files, or the recall CLI for session history.`,
			);
		}

		if (head === "bun" || head === "pi-vcc") {
			// A bare `bun` is the REPL and can run anything; the recall CLI is always `bun <script> ...`.
			if (tokens.length < 2) {
				return deny("a bare `bun` REPL is not allowed; only `bun <script> ...` (the recall CLI) is.");
			}
			// `bun -e '<code>'` runs code straight from the command line, same as a denied interpreter
			const evalFlag = tokens.find((t) => t === "-e" || t === "--eval" || t === "--print");
			if (evalFlag) {
				return deny(`\`bun ${evalFlag}\` runs code from the command line, which this read-only session forbids.`);
			}
			continue;
		}

		if (head === "git") {
			if (hasDangerousFlag(tokens)) {
				return deny(
					"this git call passes a flag that can write or run another program, which this read-only session forbids.",
				);
			}
			const sub = subcommandOf(tokens, GIT_GLOBAL_VALUE_FLAGS);
			if (!sub || !GIT_READ_SUBCOMMANDS.has(sub)) {
				return deny(`\`git ${sub ?? ""}\` is not read-only. Only read-only git subcommands are allowed here.`);
			}
			// Only the *global* position matters: `git -p log` starts $PAGER (code execution from a poisoned
			// environment), while `git cat-file -p <obj>` is just "pretty print" on a subcommand flag.
			const subIndex = tokens.indexOf(sub);
			if (tokens.slice(1, subIndex).some((t) => GIT_PAGER_FLAGS.has(flagNameOf(t)))) {
				return deny("`git -p` can start your pager, which is not read-only; run git with `--no-pager`.");
			}
			if (sub === "worktree") {
				const action = subcommandOf(["git", ...tokens.slice(subIndex + 1)], new Set());
				if (action !== "list") {
					return deny("`git worktree` can create and remove worktrees; only `git worktree list` is read-only.");
				}
			}
			continue;
		}

		if (head === "tmux") {
			const sub = subcommandOf(tokens, TMUX_GLOBAL_VALUE_FLAGS);
			if (!sub || !TMUX_READ_SUBCOMMANDS.has(sub)) {
				return deny(`\`tmux ${sub ?? ""}\` is not read-only. Only pane/session inspection is allowed here.`);
			}
			continue;
		}

		if (head === "rg") {
			// allowlist: rg is a reader, but --pre turns it into a runner
			const execFlag = tokens.find((t) => EXEC_OR_WRITE_FLAGS.has(flagNameOf(t)));
			if (execFlag) {
				return deny(
					`\`rg ${flagNameOf(execFlag)}\` runs another program for every file, which this read-only session forbids.`,
				);
			}
		} else if ((head === "tail" || head === "ls") && hasDangerousFlag(tokens, LONG_RUNNING_FLAGS)) {
			return deny(`\`${head}\` with a follow/recursive flag never returns; this session only runs bounded commands.`);
		}

		if (PLAIN_COMMANDS.has(head)) {
			const writeFlags = PER_COMMAND_WRITE_FLAGS[head];
			if (hasDangerousFlag(tokens, writeFlags ? new Set([...DANGEROUS_ANYWHERE, ...writeFlags]) : DANGEROUS_ANYWHERE)) {
				return deny(
					`\`${head}\` was given a flag that runs another program or writes a file; this session is read-only.`,
				);
			}
			if (head === "sed" && !sedIsReadOnly(tokens)) {
				return deny(
					"`sed -i` edits files in place, which this read-only session forbids. Use plain `sed -n` to print lines.",
				);
			}
			// `date`/`hostname` read the clock and the host name, but an operand turns them into setters
			const gated = FLAG_GATED_COMMANDS[head];
			if (gated && setsState(tokens, gated)) {
				return deny(
					`\`${head}\` with an operand or setter flag changes machine state instead of printing it; run it with no argument (\`date +%s\`, \`hostname -s\`).`,
				);
			}
			continue;
		}
		return deny(
			`\`${head}\` is not on the read-only allow list. Read files with the read tool; use the recall CLI for session history.`,
		);
	}

	return { ok: true };
}
