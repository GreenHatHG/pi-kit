/**
 * Find the scan root of `find` / `grep` / `rg` / `du` / `tree`, to catch unbounded scans rooted at
 * `$HOME` or `/`. The output guard only sees bytes at `tool_result`, so `grep -rl X ~ | head` — tiny
 * output, but it walks the whole home dir (on macOS `~/Library` alone is tens of GB) — slips
 * through. So this blocks it earlier, at `tool_call`.
 *
 * The block list matches exact roots only; deeper subdirs always pass:
 * - `root`: the filesystem root `/`.
 * - `home`: the whole home dir (`~`, `$HOME`, `${HOME}`, a literal home path).
 * - `system`: system dirs like `/etc`, `/var`, `/usr` (subdirs like `/etc/nginx` pass).
 */

import { maskHeredocBodies } from "./heredoc";
import { basename, splitSegmentsDetailed, stripRedirections, stripWrappers, tokenizeSegment } from "./shell-parse";
import { extractForWordLists, extractNestedCommands } from "./substitution";

type ScanKind = "root" | "home" | "system";

/** The `${HOME}` literal (built by joining so lint doesn't read it as a template placeholder). */
const BRACED_HOME = "$" + "{HOME}";

/**
 * System dirs we block on an exact match (subdirs like `/etc/nginx` pass). A union of common macOS
 * and Linux paths; an extra one that doesn't exist on the other OS is harmless.
 */
const SYSTEM_ROOTS = new Set([
	"/etc",
	"/var",
	"/usr",
	"/System",
	"/Library",
	"/Applications",
	"/opt",
	"/private",
	"/bin",
	"/sbin",
	"/dev",
	"/proc",
]);

interface ScanBlock {
	/** The command that hit, e.g. `find` / `grep` / `rg`. */
	tool: string;
	/** The raw root argument (for the message text). */
	root: string;
	kind: ScanKind;
	/** Block reason + narrowing hints sent back to the model. */
	reason: string;
}

/** One parsed scan command. */
interface ParsedScan {
	/** Command name (`find` / `grep` / `rg` / `du` / `tree`). */
	tool: string;
	/** Whether it walks directories recursively. */
	recursive: boolean;
	/** Scan root operands (pattern already removed for grep/rg). */
	roots: string[];
	/**
	 * Whether the segment this scan sits in is fed by a pipe (`build | grep -E "FAIL"`). Such a scan only
	 * filters another program's output, so it is not the workload the timeout cap is meant for.
	 */
	piped: boolean;
}

/** `grep` short flags whose letter takes a value. */
const GREP_SHORT_VALUE_FLAGS = new Set(["e", "f", "m", "A", "B", "C"]);

/** `grep` long flags that take a value (including `--`). */
const GREP_LONG_VALUE_FLAGS = new Set([
	"--regexp",
	"--file",
	"--max-count",
	"--after-context",
	"--before-context",
	"--context",
	"--include",
	"--exclude",
	"--exclude-dir",
	"--exclude-from",
	"--label",
	"--binary-files",
	"--devices",
	"--directories",
	"--group-separator",
]);

/** `rg` short flags whose letter takes a value (note `-r` is --replace, not recursive). */
const RG_SHORT_VALUE_FLAGS = new Set(["e", "f", "r", "t", "T", "g", "m", "A", "B", "C", "j", "M", "E"]);

/** `rg` long flags that take a value (including `--`). */
const RG_LONG_VALUE_FLAGS = new Set([
	"--regexp",
	"--file",
	"--replace",
	"--type",
	"--type-not",
	"--glob",
	"--iglob",
	"--max-count",
	"--after-context",
	"--before-context",
	"--context",
	"--threads",
	"--max-columns",
	"--max-depth",
	"--max-filesize",
	"--encoding",
	"--engine",
	"--sort",
	"--sortr",
	"--pre",
	"--pre-glob",
	"--hostname-bin",
	"--color",
	"--colors",
]);

/** Classify a root literal as `root` / `home` / `system`; null means pass (including `.` and subdirs). */
function classifyRoot(raw: string, home: string): ScanKind | null {
	if (raw === "") return null;
	if (/^\/+$/.test(raw)) return "root";
	const dir = raw.replace(/\/+$/, "");
	if (dir === "~" || dir === "$HOME" || dir === BRACED_HOME) return "home";
	if (home) {
		const normalizedHome = home.replace(/\/+$/, "");
		if (normalizedHome !== "" && dir === normalizedHome) return "home";
	}
	if (SYSTEM_ROOTS.has(dir)) return "system";
	return null;
}

/** `find` starting points (all operands before the first expression flag). */
function findRoots(args: string[]): string[] {
	// GNU find allows several starting points; `-H`/`-L`/`-P` (no value) and `-D`/`-O` (value) may come first.
	const PRE_NOARG = new Set(["-H", "-L", "-P"]);
	const PRE_ARG = new Set(["-D", "-O"]);
	let endOfOptions = false;
	const startingPoints: string[] = [];

	for (let i = 0; i < args.length; i++) {
		const token = args[i] ?? "";
		if (!endOfOptions && token === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && token.startsWith("-") && token.length > 1) {
			if (PRE_NOARG.has(token)) continue;
			if (PRE_ARG.has(token)) {
				i++;
				continue;
			}
			break; // reached the expression, nothing after is a starting point
		}
		startingPoints.push(token);
	}
	return startingPoints;
}

/**
 * `grep` roots are the operands after the pattern (with `-e`/`-f`, every operand is a root).
 * The `recursive` flag is kept only so the scan-block check can skip non-recursive grep — a
 * single-file grep like `grep foo /` can't walk a tree, so it's not a scan (but it still gets
 * the 5-minute timeout cap, since a pathological regex on a huge file hangs just the same).
 */
function grepRoots(args: string[]): { recursive: boolean; roots: string[] } {
	let recursive = false;
	let patternProvided = false;
	let endOfOptions = false;
	const operands: string[] = [];

	for (let i = 0; i < args.length; i++) {
		const token = args[i] ?? "";
		if (!endOfOptions && token === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && token.startsWith("--")) {
			const name = token.split("=")[0] ?? "";
			if (name === "--recursive" || name === "--dereference-recursive") recursive = true;
			if (name === "--regexp" || name === "--file") patternProvided = true;
			if (!token.includes("=") && GREP_LONG_VALUE_FLAGS.has(name)) i++;
			continue;
		}
		if (!endOfOptions && token.startsWith("-") && token.length > 1) {
			const cluster = token.slice(1);
			if (/[rR]/.test(cluster)) recursive = true;
			if (/[ef]/.test(cluster)) patternProvided = true;
			if (GREP_SHORT_VALUE_FLAGS.has(cluster[cluster.length - 1] ?? "")) i++;
			continue;
		}
		operands.push(token);
	}

	if (!patternProvided && operands.length === 0) return { recursive, roots: [] };
	return { recursive, roots: patternProvided ? operands : operands.slice(1) };
}

/** `rg` is recursive by default; roots are the operands after the pattern (with `-e`/`-f`, every operand is a root). */
function rgRoots(args: string[]): { recursive: boolean; roots: string[] } {
	let patternProvided = false;
	let endOfOptions = false;
	const operands: string[] = [];

	for (let i = 0; i < args.length; i++) {
		const token = args[i] ?? "";
		if (!endOfOptions && token === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && token.startsWith("--")) {
			const name = token.split("=")[0] ?? "";
			if (name === "--regexp" || name === "--file") patternProvided = true;
			if (!token.includes("=") && RG_LONG_VALUE_FLAGS.has(name)) i++;
			continue;
		}
		if (!endOfOptions && token.startsWith("-") && token.length > 1) {
			const cluster = token.slice(1);
			if (cluster.includes("e") || cluster.includes("f")) patternProvided = true;
			if (RG_SHORT_VALUE_FLAGS.has(cluster[cluster.length - 1] ?? "")) i++;
			continue;
		}
		operands.push(token);
	}

	return { recursive: true, roots: patternProvided ? operands : operands.slice(1) };
}

/** `du`/`tree` flags that take a value; otherwise the value is mistaken for a scan root. */
const DU_VALUE_FLAGS = new Set([
	"-d",
	"-t",
	"-B",
	"--block-size",
	"--exclude",
	"--exclude-from",
	"--max-depth",
	"--threshold",
	"--time-style",
]);

const TREE_VALUE_FLAGS = new Set(["-H", "-I", "-L", "-P", "-o", "--ignore", "--level", "--pattern", "--output"]);

/** Non-flag operands (for `du`/`tree`), skipping flags and their separate values. */
function plainRoots(args: string[], valueFlags: Set<string>): string[] {
	const roots: string[] = [];
	let endOfOptions = false;
	for (let i = 0; i < args.length; i++) {
		const token = args[i] ?? "";
		if (!endOfOptions && token === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && token.startsWith("--")) {
			const name = token.split("=")[0] ?? "";
			if (!token.includes("=") && valueFlags.has(name)) i++;
			continue;
		}
		if (!endOfOptions && token.startsWith("-") && token.length > 1) {
			if (valueFlags.has(token)) i++;
			continue;
		}
		roots.push(token);
	}
	return roots;
}

/** Parse every `find`/`grep`/`rg`/`du`/`tree` scan root in the command, in order of appearance. */
export function parseScanCommands(command: string, depth = 0): ParsedScan[] {
	const out: ParsedScan[] = [];
	if (!command || depth > 8) return out;
	// Heredoc bodies are text handed to a program, not commands this shell will run.
	const masked = maskHeredocBodies(command);
	for (const nested of extractNestedCommands(masked)) out.push(...parseScanCommands(nested, depth + 1));
	for (const words of extractForWordLists(masked)) out.push(...parseScanCommands(words, depth + 1));
	for (const segment of splitSegmentsDetailed(masked)) {
		const tokens = stripWrappers(tokenizeSegment(stripRedirections(segment.text)));
		if (tokens.length === 0) continue;
		const tool = basename(tokens[0] ?? "");
		const args = tokens.slice(1);
		if (tool === "find") {
			out.push({ tool, recursive: true, roots: findRoots(args), piped: segment.piped });
		} else if (tool === "grep" || tool === "egrep" || tool === "fgrep") {
			// Every grep is parsed (roots + recursion flag); the block check skips non-recursive ones,
			// but the timeout cap covers them all — see `searchTimeoutInjection`.
			out.push({ tool, ...grepRoots(args), piped: segment.piped });
		} else if (tool === "rg") {
			const { roots } = rgRoots(args);
			out.push({ tool, recursive: true, roots, piped: segment.piped });
		} else if (tool === "du" || tool === "tree") {
			const valueFlags = tool === "du" ? DU_VALUE_FLAGS : TREE_VALUE_FLAGS;
			out.push({ tool, recursive: true, roots: plainRoots(args, valueFlags), piped: segment.piped });
		}
	}
	return out;
}

/** Build the block reason and narrowing hints (model-visible). */
function buildScanReason(tool: string, root: string, kind: ScanKind): string {
	const headline =
		kind === "root"
			? `Blocked before running: \`${tool}\` was asked to scan the filesystem root \`${root}\`.`
			: kind === "home"
				? `Blocked before running: \`${tool}\` was asked to scan your entire home directory (\`${root}\`).`
				: `Blocked before running: \`${tool}\` was asked to scan the system directory \`${root}\`.`;
	const fallback =
		kind === "home"
			? "- If you truly need all of `~`: `rg --hidden -g '!Library/**' -g '!**/node_modules/**' -g '!**/.git/**' <pattern> ~`."
			: `- If you truly need \`${root}\`: bound it — \`find ${root} -maxdepth 2 -name '<name>' 2>/dev/null\`.`;
	return [
		`[BASH SCAN GUARD] ${headline}`,
		"This walks a large or system tree and can take many minutes while producing almost no output.",
		"Scope it instead:",
		"- Code search: `rg -l <pattern> <project-dir>` (rg is fast and respects .gitignore); add `-g '!**/node_modules/**'` if needed.",
		"- Find by name: `mdfind -name '<name>'` (macOS Spotlight index, near-instant).",
		"- Find an executable: `command -v <name>` / `type -a <name>`; for a global package: `npm root -g`, `npm ls -g --depth=0`, `ls /usr/lib/node_modules`.",
		fallback,
		"Re-issue a scoped command.",
	].join("\n");
}

/** True for the grep family: `grep`/`egrep`/`fgrep`. */
function toolEndsWithGrep(tool: string): boolean {
	return tool === "grep" || tool === "egrep" || tool === "fgrep";
}

/**
 * Check whether the command has an unbounded scan rooted at `$HOME`, `/`, or an exact system dir.
 * Returns a `ScanBlock` (with reason) on a hit, else null.
 */
export function detectBlockedScan(command: string, opts: { home: string }): ScanBlock | null {
	for (const scan of parseScanCommands(command)) {
		// Non-recursive grep reads explicit files only — it can't walk a tree, so it never blocks.
		// (`egrep`/`fgrep` are the same tool under old names.)
		if (toolEndsWithGrep(scan.tool) && !scan.recursive) continue;
		for (const root of scan.roots) {
			const kind = classifyRoot(root, opts.home);
			if (kind) return { tool: scan.tool, root, kind, reason: buildScanReason(scan.tool, root, kind) };
		}
	}
	return null;
}
