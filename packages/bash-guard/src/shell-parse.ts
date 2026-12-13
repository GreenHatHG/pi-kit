/**
 * Segment and token parsing for shell command text, shared by the scan guard, the command
 * classifier, and the read-only fence.
 *
 * Quote-aware on purpose, but not a full shell parser: matching stays literal (`~`, `$HOME`, a
 * literal home path) and never resolves real paths. The guard wants few false hits, not to catch an
 * attacker, and a pure helper should not stat the filesystem anyway.
 */

/** Leading env assignment at segment start (`FOO=bar cmd`); also used by the command classifier. */
export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Command wrappers we skip past. */
const WRAPPERS = new Set([
	"sudo",
	"doas",
	"command",
	"builtin",
	"exec",
	"env",
	"xargs",
	"nice",
	"nohup",
	"time",
	"stdbuf",
]);

/** Wrapper flags that take a value (err on the side of eating more: that only under-reports, never over-blocks). */
const WRAPPER_VALUE_FLAGS = new Set([
	"-u",
	"-g",
	"-p",
	"-C",
	"-h",
	"-r",
	"-t",
	"-U",
	"-I",
	"-i",
	"-L",
	"-s",
	"-a",
	"-E",
	"-P",
	"-d",
	"-n",
	"-o",
	"-e",
]);

/** One command segment plus how it was fed. */
interface SplitSegment {
	text: string;
	/** Preceded by a pipe (`|` or `|&`) — its stdin comes from the previous segment. */
	piped: boolean;
}

/** Take a path's basename, to catch absolute calls like `/usr/bin/grep`. */
export function basename(token: string): string {
	const idx = token.lastIndexOf("/");
	return idx >= 0 ? token.slice(idx + 1) : token;
}

/**
 * Split segments on `;` `&` `|` and newlines, quote-aware — a `"a\|b"` (grep alternation) inside
 * double quotes must not count as a pipe. Backslash-escaped chars don't split either. The `&` of a
 * descriptor duplication (`2>&1`) is not a separator and stays in its segment.
 */
export function splitSegments(command: string): string[] {
	return splitSegmentsDetailed(command).map((segment) => segment.text);
}

/**
 * Same split as {@link splitSegments}, but each segment also records whether a pipe fed it.
 *
 * Only a real pipe counts (`|`, or bash's `|&`); `||` is an or-branch and runs standalone with no
 * stdin, so `rg foo || echo none` keeps its cap. Consecutive separators keep the pending flag:
 * the second `|` of `||` and the `&` of `|&` must not clear it.
 */
export function splitSegmentsDetailed(command: string): SplitSegment[] {
	const segments: SplitSegment[] = [];
	let current = "";
	let currentPiped = false;
	let inComment = false;
	let lineStart = 0;
	/** Last meaningful char outside a comment: tells a continued pipeline from a fresh command. */
	let lastSignificant = "";
	let quote: "'" | '"' | null = null;

	const flush = (): void => {
		if (current.trim() !== "") segments.push({ text: current, piped: currentPiped });
		current = "";
	};
	const mark = (ch: string): void => {
		if (!/\s/.test(ch)) lastSignificant = ch;
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i] ?? "";

		if (inComment) {
			// The newline itself is not part of the comment's text, so segments stay byte-identical.
			if (ch === "\n") {
				inComment = false;
				flush();
				// Blank and comment-only lines don't break a pipeline: `producer |`, `# why`, filter.
				if (lastSignificant !== "|" && lastSignificant !== "&") currentPiped = false;
				lineStart = i + 1;
			} else {
				current += ch;
			}
			continue;
		}

		if (quote === "'") {
			current += ch;
			mark(ch);
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			current += ch;
			if (ch === "\\" && i + 1 < command.length) {
				current += command[i + 1];
				i++;
				continue;
			}
			mark(ch);
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			mark(ch);
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			current += ch + command[i + 1];
			i++;
			continue;
		}
		if (ch === "#" && startsComment(command, i, lineStart)) {
			// A comment is not command text, so it neither feeds a pipe nor opens a quote.
			inComment = true;
			current += ch;
			continue;
		}
		if (ch === ";" || ch === "&" || ch === "|" || ch === "\n") {
			// `2>&1` / `>&2` duplicates a descriptor, it does not separate commands. Splitting there left a
			// stray `1` segment, so `grep ... 2>&1 | head` classified as unknown and got the 30KB limit
			// (real case: 2 lines / 30KB slipped through while the same command without `2>&1` was capped).
			if (ch === "&" && command[i - 1] === ">") {
				current += ch;
				continue;
			}
			flush();
			// Tracked across every separator, including one with an empty left side, so a slice like
			// ` | bash` still marks `bash` as pipe-fed.
			if (ch === "|") {
				currentPiped = command[i + 1] !== "|" && command[i - 1] !== "|";
			} else if (ch === "&") {
				if (command[i - 1] !== "|") currentPiped = false; // `|&` keeps what the `|` set
			} else if (ch === "\n") {
				if (lastSignificant !== "|" && lastSignificant !== "&") currentPiped = false;
				lineStart = i + 1;
			} else {
				currentPiped = false;
			}
			lastSignificant = ch === "\n" ? lastSignificant : ch;
			continue;
		}
		current += ch;
		mark(ch);
	}
	flush();
	return segments;
}

/** Tokenizer inside a segment: handles single quotes (literal), double quotes (keep `$VAR` and escapes), and backslashes. */
export function tokenizeSegment(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let has = false;
	let i = 0;
	while (i < segment.length) {
		const ch = segment[i] ?? "";
		if (ch === "'") {
			has = true;
			i++;
			while (i < segment.length && segment[i] !== "'") {
				current += segment[i];
				i++;
			}
			i++; // skip the closing single quote
			continue;
		}
		if (ch === '"') {
			has = true;
			i++;
			while (i < segment.length && segment[i] !== '"') {
				const inner = segment[i];
				if (inner === "\\" && i + 1 < segment.length && '"\\$`'.includes(segment[i + 1] ?? "")) {
					current += segment[i + 1];
					i += 2;
					continue;
				}
				current += inner;
				i++;
			}
			i++; // skip the closing double quote
			continue;
		}
		if (ch === "\\" && i + 1 < segment.length) {
			current += segment[i + 1];
			has = true;
			i += 2;
			continue;
		}
		if (/\s/.test(ch)) {
			if (has || current) tokens.push(current);
			current = "";
			has = false;
			i++;
			continue;
		}
		current += ch;
		has = true;
		i++;
	}
	if (has || current) tokens.push(current);
	return tokens;
}

/**
 * Strip redirections (`2>/dev/null`, `> /tmp/out`, `<in`) so a redirect target isn't mistaken for a
 * scan root. Only touches unquoted shell syntax, so `rg "a>b" .` keeps its pattern.
 */
export function stripRedirections(segment: string): string {
	let out = "";
	let quote: "'" | '"' | null = null;
	let i = 0;
	while (i < segment.length) {
		const ch = segment[i] ?? "";
		if (quote) {
			out += ch;
			if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
				out += segment[i + 1];
				i += 2;
				continue;
			}
			if (ch === quote) quote = null;
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			out += ch;
			i++;
			continue;
		}
		if (ch === "\\" && i + 1 < segment.length) {
			out += ch + segment[i + 1];
			i += 2;
			continue;
		}

		let operatorStart = i;
		while (operatorStart < segment.length && /\d/.test(segment[operatorStart] ?? "")) operatorStart++;
		if (operatorStart < segment.length && (segment[operatorStart] === "<" || segment[operatorStart] === ">")) {
			let afterOperator = operatorStart + 1;
			if (
				afterOperator < segment.length &&
				(segment[afterOperator] === segment[operatorStart] || segment[afterOperator] === "&")
			) {
				afterOperator++;
			}
			while (afterOperator < segment.length && /\s/.test(segment[afterOperator] ?? "")) afterOperator++;
			while (afterOperator < segment.length) {
				const targetChar = segment[afterOperator];
				if (targetChar === "'" || targetChar === '"') {
					const targetQuote = targetChar;
					afterOperator++;
					while (afterOperator < segment.length && segment[afterOperator] !== targetQuote) {
						if (segment[afterOperator] === "\\" && targetQuote === '"') afterOperator++;
						afterOperator++;
					}
					afterOperator++;
					continue;
				}
				if (/\s|[;&|]/.test(targetChar ?? "")) break;
				afterOperator++;
			}
			out += " ";
			i = afterOperator;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

/** Strip leading `NAME=value` assignments and wrappers like `sudo`/`env`/`xargs`. */
export function stripWrappers(tokens: string[]): string[] {
	const out = tokens.slice();
	for (let guard = 0; guard < 10; guard++) {
		while (out.length > 0 && ASSIGNMENT.test(out[0] ?? "")) out.shift();
		if (out.length === 0) break;
		if (!WRAPPERS.has(basename(out[0] ?? ""))) break;
		out.shift();
		while (out.length > 0 && (out[0] ?? "").startsWith("-") && out[0] !== "--") {
			const flag = out.shift() as string;
			if (WRAPPER_VALUE_FLAGS.has(flag)) out.shift();
		}
		if (out[0] === "--") out.shift();
	}
	return out;
}

/** True when `#` right here starts a comment: at line start, or after a metacharacter that ends a word. */
export function startsComment(command: string, index: number, lineStart: number): boolean {
	if (index === lineStart) return true;
	// `${#x}` is a length expansion, not a comment.
	if (command[index - 1] === "{" && command[index - 2] === "$") return false;
	return /[\s;&|(){}]/.test(command[index - 1] ?? " ");
}
