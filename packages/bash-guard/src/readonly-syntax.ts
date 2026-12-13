/**
 * Redirect handling for the read-only fence. Unlike `stripRedirections` (which drops them), this
 * keeps operator, target and offsets, because the fence has to judge each redirect instead of
 * ignoring it.
 */

/** One redirect as written in the command: the operator, its target word, and where it sits. */
interface RawRedirect {
	/** `<`, `<>`, `>`, `>>` or `>&`. */
	op: string;
	/** The word after the operator (`/dev/null`, `1`, a path, ...). */
	target: string;
	/** Offsets of the whole redirect (fd digits included), for masking the allowed ones out. */
	start: number;
	end: number;
	/** The ambiguous `&` in `>&file` / `&>file`, kept so the denial can name the right rewrite. */
	closeTo?: string | undefined;
}

/**
 * Redirects that cannot create a file: stderr discarded or merged into stdout, and any stream sent
 * to `/dev/null`.
 *
 * They are allowed because they are the reflex pasted into half of all shell one-liners
 * (`... 2>/dev/null | head`), and blocking them costs a full turn each time while writing nothing
 * anywhere. This is deliberately narrow: the target must be exactly `/dev/null`, so `2> /tmp/x` —
 * which *looks* like silencing and actually writes a file — stays blocked, as does every other
 * target, `2>&2`, `>&file`, and the `&>` form. `<` (stdin) is read-only and allowed; `<>` is not,
 * because it opens for writing and creates the file.
 */
function isDiscardRedirect(r: RawRedirect): boolean {
	if (r.op === "<") {
		// Process substitution: `<(...)` is not redirection at all, it runs a command and feeds the
		// result in. Denied and named, rather than silently treated as "reads stdin".
		if (r.target.startsWith("(")) return false;
		return true;
	}
	// `>&` is two different operators depending on the shell: `2>&1` duplicates a descriptor (no file),
	// while `&>word`/`>&word` truncates a file. A numeric target is unambiguously the first form.
	if (r.op === ">&") return /^\d+$/.test(r.target);
	if (r.op === ">" || r.op === ">>") {
		if (r.target !== "/dev/null") return false;
		// `ls >&/dev/null` is bash's `&>` form (discard); zsh reads the same text as fd 1 to a file named
		// /dev/null, i.e. the same file. Either way nothing new is created, but the ambiguity is not worth
		// the argument: `2>/dev/null` says the same thing and reads the same in both shells.
		return r.closeTo === undefined;
	}
	return false;
}

/**
 * Redirects that would be allowed if written the plain way, so the denial can name that form instead
 * of leaving the model to guess (or to retry with the same shape).
 */
export function writeRedirectAdvice(r: RawRedirect): string {
	if (r.op === "<>") {
		return "`<>` opens a file for reading *and writing* (it creates it); use `<` for stdin.";
	}
	if ((r.op === "<" || r.op === ">") && r.target.startsWith("(")) {
		return `\`${r.op}(${r.target.slice(1)}\` is process substitution, which runs that command; this session only runs the commands it can check on their own.`;
	}
	if (r.op === ">&") {
		return `\`>&${r.target}\` redirects a stream into \`${r.target}\`; only a numeric target (\`2>&1\`) duplicates a descriptor — use a pipe instead.`;
	}
	if (r.closeTo !== undefined) {
		return `\`${r.op}\` here is the \`&>\` file-redirect form; use \`2>/dev/null\` to discard stderr.`;
	}
	return `output redirects are not allowed (\`${r.op}${r.target}\` writes a stream). Use a pipe, or \`2>/dev/null\` to discard stderr.`;
}

interface RawScan {
	/** Every redirect found outside quotes. */
	redirects: RawRedirect[];
	/** The quote never closed, so the command can't be parsed reliably. */
	unbalanced: boolean;
}

/**
 * Walk the raw command outside quotes and collect every redirect, with its fd prefix where present
 * (`2>/dev/null` and `>/dev/null` both land here). Unlike `stripRedirections` in shell-parse, this
 * keeps the operators and targets, because the fence has to judge them rather than drop them.
 */
export function scanRaw(command: string): RawScan {
	const redirects: RawRedirect[] = [];
	let quote: "'" | '"' | null = null;
	let i = 0;
	while (i < command.length) {
		const ch = command[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			i++;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === '"') quote = null;
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			i++;
			continue;
		}
		if (ch === "\\") {
			i += 2;
			continue;
		}
		// A leading run of digits is a file descriptor, not a number: only treat it as one when an
		// operator actually follows, else put it back and let the loop walk it normally.
		const fdStart = i;
		while (i < command.length && /\d/.test(command[i] ?? "")) i++;
		const opChar = command[i];
		if (opChar !== "<" && opChar !== ">") {
			i = fdStart + 1;
			continue;
		}
		let op = opChar;
		i++;
		if (opChar === "<" && command[i] === ">") {
			// `<>` opens for reading *and writing*, creating the file: the one `<` form that is not a read
			op = "<>";
			i++;
		} else if (command[i] === opChar) {
			op += command[i];
			i++;
		} else if (opChar === ">" && command[i] === "&") {
			op += "&";
			i++;
		}
		// `&>file` and `>&file` are the same redirect; only the first is the form this fence allows for
		// /dev/null, so remember the preceding `&` and let the denial name the rewrite.
		const closeTo = opChar === ">" && (command[fdStart - 1] === "&" || op === ">&") ? "&" : undefined;
		let target = "";
		// `> /dev/null` and `>/dev/null` are both common, so skip the optional space
		while (i < command.length && (command[i] === " " || command[i] === "\t")) i++;
		while (i < command.length && !/[\s;&|]/.test(command[i] ?? "")) {
			target += command[i];
			i++;
		}
		redirects.push({ op, target, start: fdStart, end: i, closeTo: op === "<" || op === "<>" ? undefined : closeTo });
	}
	return { redirects, unbalanced: quote !== null };
}

/**
 * Blank out the redirects that are allowed, so the segment splitter never sees them.
 *
 * Needed because `&` is a segment separator here: without masking, `rg x . 2>&1 | head` splits at the
 * `&` and the trailing `1` reads as an unknown command. Only discard redirects are masked — a
 * writing one has already been denied by the time this runs.
 */
export function maskDiscardRedirects(command: string): string {
	let out = command;
	for (const r of scanRaw(command).redirects) {
		if (!isDiscardRedirect(r)) continue;
		out = out.slice(0, r.start) + " ".repeat(r.end - r.start) + out.slice(r.end);
	}
	return out;
}

/** The first unquoted redirect that could create a file, or undefined when every one is a discard. */
export function firstWritingRedirect(command: string): RawRedirect | undefined {
	return scanRaw(command).redirects.find((r) => !isDiscardRedirect(r));
}
