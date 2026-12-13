/**
 * Allow/deny data for the read-only fence. Kept apart from the judging code: these lists are the
 * part that grows with every false positive, and a reviewer should be able to read them alone.
 */

export type ReadOnlyVerdict = { ok: true } | { ok: false; reason: string };

/**
 * `bun` and `pi-vcc` are the session-recall CLI (its runtime is bun, or a compiled binary).
 * They stay hardcoded rather than injected: the brief template is the only thing that puts a CLI
 * in front of the advisor, so there is exactly one family to allow, and a path prefix match on a
 * multi-token command is both fussy and easy to get wrong.
 */
export const PLAIN_COMMANDS = new Set([
	"rg",
	"grep",
	"egrep",
	"fgrep",
	"sed",
	"head",
	"tail",
	"wc",
	"ls",
	"stat",
	"file",
	"less",
	"sort",
	"uniq",
	"cut",
	"tr",
	"diff",
	"jq",
	// name/path lookup and bounded listing: read-only, and `... | xargs wc -l` used to trip over
	// them. `find` is allowed only without -exec/-delete (see DANGEROUS_ANYWHERE).
	"find",
	"tree",
	"which",
	"whereis",
	"pwd",
	"uname",
	"id",
	"test",
	"[",
	// allowed only with no operand left over; see FLAG_GATED_COMMANDS
	"date",
	"hostname",
]);

/**
 * Shell builtins that only read or print. They are allowed because advisors write shell pipelines
 * constantly (`... | head; echo ---; ...`, `cd <abs> && git log`) and re-running a whole line for a
 * cosmetic `echo` is pure waste. Being a builtin is not the reason they are safe: `scanRaw` still
 * rejects any redirect, so `echo x > file` stays blocked.
 *
 * Deliberately not here: `read` (eats stdin a pipeline may need), `.`/`source`/`eval` (run arbitrary
 * code), `export`/`unset` (mutate the environment later commands see), `exec` (replaces the shell).
 */
export const SHELL_READ_ONLY = new Set(["echo", "printf", "cd", "true", "false", ":"]);

/**
 * Loops and conditionals. Denied by name instead of being left to the generic "unknown command"
 * branch, because the body is never what gets judged: `for f in x; do <body>; done` is split on `;`
 * and the segment that fails today is `do`. Someone adding `do` to the allowlist to fix that false
 * positive would silently make every loop body unjudged code. Naming them keeps the deny deliberate
 * and gives the model a reason it can act on (run the body command on its own).
 */
export const SHELL_CONTROL_FLOW = new Set([
	"for",
	"while",
	"until",
	"if",
	"then",
	"elif",
	"else",
	"fi",
	"do",
	"done",
	"case",
	"esac",
	"select",
	"{",
	"}",
	"(",
	")",
]);

/** git subcommands that only read. Anything else (checkout/commit/reset/clean/push/...) is denied. */
export const GIT_READ_SUBCOMMANDS = new Set([
	"log",
	"show",
	"diff",
	"status",
	"blame",
	"rev-parse",
	"rev-list",
	"branch",
	"ls-files",
	"show-branch",
	"name-rev",
	"describe",
	"shortlog",
	"grep",
	"ls-tree",
	"cat-file",
	"config",
	// Read-only too, and each one showed up as a false positive: `git tag --contains`,
	// `git reflog show`, `git merge-base HEAD MERGE_HEAD`. `git worktree` reads with `list` and writes
	// with `add`/`prune` — worktreeOf() below keeps the read-only subcommand only.
	"tag",
	"reflog",
	"merge-base",
	"for-each-ref",
	"symbolic-ref",
	"show-ref",
	"worktree",
	"count-objects",
	"verify-pack",
	"var",
]);

/** tmux subcommands that only read. Any kill, send-keys, set-hook, run-shell or new-session is denied. */
export const TMUX_READ_SUBCOMMANDS = new Set([
	"capture-pane",
	"has-session",
	"ls",
	"list-sessions",
	"display-message",
	"show-environment",
	"show-options",
]);

/** Wrappers whose own flags can take a value; the value must be skipped before reading subcommands. */
export const GIT_GLOBAL_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

export const TMUX_GLOBAL_VALUE_FLAGS = new Set(["-L", "-S", "-f"]);

/**
 * Explicit "never allowed" list. These are already outside the allowlist; they are named so the
 * denial can say "this can never run here" instead of "unknown command", which teaches the model
 * faster and keeps the reason short.
 */
export const NEVER_ALLOWED = new Set([
	"cat",
	"tee",
	"dd",
	"rm",
	"mv",
	"cp",
	"rsync",
	"chmod",
	"chown",
	"kill",
	"killall",
	"pkill",
	"sudo",
	"su",
	"npm",
	"pnpm",
	"yarn",
	"npx",
	"brew",
	"pip",
	"pip3",
	"uv",
	"cargo",
	"go",
	"make",
	"docker",
	"curl",
	"wget",
	"nc",
	"ssh",
	"scp",
	"node",
	"python",
	"python3",
	"perl",
	"ruby",
	"osascript",
	"vim",
	"vi",
	"nano",
	"emacs",
	"awk",
]);

/**
 * Wrappers hand the command to another program, so they are denied outright: an allowlist rule that
 * looks at the token after `sudo`/`env`/`xargs` is one indirection away from being wrong.
 * A plain leading `NAME=value` assignment is harmless, so that one is skipped.
 *
 * `timeout` is the exception: it only bounds a run, and the briefs tell the model to use it, so it is
 * unwrapped and its inner command is judged like any other.
 */
export const WRAPPER_COMMANDS = new Set(["sudo", "doas", "env", "xargs", "command", "nohup", "exec", "nice"]);

/** `xargs` flags that take no value and cannot make xargs write: only knobs that shape how it calls the callee. */
export const XARGS_SAFE_NO_VALUE = new Set([
	"-0",
	"--null",
	"-r",
	"--no-run-if-empty",
	"-t",
	"--verbose",
	"-p",
	"--interactive",
	"-x",
	"--exit",
	"-o",
	"--open-tty",
]);

/** `timeout` flags that take a separate value, e.g. `timeout -s KILL 5 cmd`. */
export const TIMEOUT_VALUE_FLAGS = new Set(["-s", "--signal", "-k", "--kill-after"]);

/**
 * Read-only *when given no operand*. `date` prints the clock and `hostname` prints the host name —
 * until an operand turns them into setters (BSD `date 0101120099`, `hostname evil.example`).
 * `date -s`/`hostname -F` do not exist on BSD but do on GNU, so both the setter *flags* and the bare
 * operand are refused.
 *
 * They are worth the special case because both showed up in real advisor sessions while probing
 * sandbox and environment questions. (On this machine they need root anyway, so it is belt and
 * braces — but "needs root" is not a property the fence should rely on.)
 */
export const FLAG_GATED_COMMANDS: Record<string, { setterFlags: Set<string>; valueFlags: Set<string> }> = {
	// A leading `+` is date's output format, not a value: `date +%s` prints.
	date: {
		setterFlags: new Set(["-s", "--set"]),
		valueFlags: new Set(["-f", "-r", "-v", "--date", "--reference"]),
	},
	hostname: {
		setterFlags: new Set(["-F", "--file", "--nis"]),
		valueFlags: new Set(),
	},
};

/** `tail`/`ls` flags that never return. Short forms only match exactly, so `-n 50` is untouched. */
export const LONG_RUNNING_FLAGS = new Set(["-f", "-F", "-R"]);

/**
 * Any flag that points at a file or another program. `sed -i` is covered by sedIsReadOnly; these are
 * here because the tool can write (`jq --in-place`) or execute (`rg --pre`, `git --exec-path`,
 * `git --upload-pack`, `rg --hostname-bin`). A pattern that merely starts with `-` is still treated
 * as a flag: saying no to a weird pattern costs one turn, saying yes to `--pre` costs the fence.
 */
export const EXEC_OR_WRITE_FLAGS = new Set([
	"--pre",
	"--pre-glob",
	"--hostname-bin",
	"--exec-path",
	"--upload-pack",
	"--receive-pack",
	"--in-place",
	"--config-env",
]);

/**
 * Flags that hand a file to a program in the allow list, so the "only reads files" premise stops
 * holding. Checked for *every* allowed command, not just one of them.
 *
 * `-f`/`--file` is deliberately absent: it is a *read-from* flag everywhere it appears here
 * (`sort -f` ignores case, `uniq -f N` skips fields), and the commands that execute instead
 * (`grep -f` reads a pattern file) are read-only by construction.
 */
export const DANGEROUS_ANYWHERE = new Set([
	"--exec",
	"-exec",
	"-execdir",
	"-ok",
	"-okdir",
	"-delete",
	"-fdelete",
	"-fls",
	"-fprint",
	"-fprint0",
	"-fprintf",
]);

/**
 * `-o` / `--output` write a file for these two, but mean "only matching" for `grep`/`rg` and "OR" for
 * `find`, so the check has to be per command instead of global.
 */
export const PER_COMMAND_WRITE_FLAGS: Record<string, Set<string>> = {
	sort: new Set(["-o", "--output"]),
	tree: new Set(["-o", "--output"]),
};

/** `xargs` optionally opens a file to read its items from; the rest of the file is left to the callee. */
export const XARGS_OPENS_FILE = new Set(["-a", "--arg-file"]);

export const XARGS_VALUE_FLAGS = new Set([
	"-a",
	"--arg-file",
	"-d",
	"--delimiter",
	"-E",
	"--eof",
	"-I",
	"--replace",
	"-L",
	"--max-lines",
	"-n",
	"--max-args",
	"-P",
	"--max-procs",
	"-s",
	"--max-chars",
	"--process-slot-var",
]);

/** Git's pager override; an argument here runs as a program (there is no `--pager` long form). */
export const GIT_PAGER_FLAGS = new Set(["-p", "--paginate"]);
