// Translation separator. » glyphs so it can't collide with original `---`;
// plain text (no markdown meaning), no styling in the TUI renderer.
// 30 glyphs, ~one terminal line.
export const SEP = "»»»»»»»»»»»»»»»»»»»»»»»»»»»»»»»";

export function mostlyCJK(text: string): boolean {
	const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
	if (cjk > text.replace(/\s/g, "").length * 0.3) return true;
	// ASCII-diluted Chinese (dense paths / package names / identifiers) can
	// drop the ratio below 0.3. A natural Chinese sentence always contains a
	// long run of consecutive CJK chars; English prose mentioning the odd
	// Chinese term does not, so a run of >= 8 chars means "already Chinese".
	return /[\u4e00-\u9fff]{8,}/.test(text);
}

// A prose slice sits between two code fences (or at a text edge). Its leading
// and trailing whitespace belongs to the fence layout, not to the prose: keep
// it out of the chunks so reassemble can put the block back on its own line.
function sliceEdges(prose: string): { lead: string; core: string; trail: string } {
	if (prose.trim() === "") return { lead: prose, core: "", trail: "" };
	const lead = /^\s*/.exec(prose)?.[0] ?? "";
	const trail = /\s*$/.exec(prose)?.[0] ?? "";
	return { lead, core: prose.slice(lead.length, prose.length - trail.length), trail };
}

// Replace fenced code blocks with placeholders so doubao never sees code.
// Prose between fences is further split into paragraphs (blank-line
// separated), and each paragraph is split again where a table starts or
// ends, so a table gets translated cell-by-cell even when a heading or a
// lead-in sentence sits on the line right above it.
type ProseChunk = { text: string; gap: string; para: number; table: boolean };

// Mirror of marked's table rule (the TUI uses marked): a header line that
// is not indented 4+ spaces (that is a code block), then a delimiter row
// with 1+ dashes per cell and the same cell count. Any other shape is prose.
function isAlignRow(line: string): string[] | null {
	const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	if (!body) return null;
	const cells = body.split("|").map((c) => c.trim());
	return cells.every((c) => /^:?-+:?$/.test(c)) ? cells : null;
}

// marked ends table rows at a blank line or the start of another block.
function startsNewBlock(line: string): boolean {
	return /^ {0,3}(#{1,6}\s|>|```|~~~|[*+-]\s|\d+[.)]\s)/.test(line) || /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line);
}

// Split a table row on unescaped pipes, keeping its leading/trailing shape.
export function splitTableRow(line: string): { leading: boolean; trailing: boolean; cells: string[] } {
	const trimmed = line.trim();
	const leading = trimmed.startsWith("|");
	const trailing = trimmed.endsWith("|");
	let body = trimmed;
	if (leading) body = body.slice(1);
	if (trailing && body.endsWith("|")) body = body.slice(0, -1);
	return { leading, trailing, cells: body.split(/(?<!\\)\|/).map((c) => c.trim()) };
}

function isTableStart(lines: string[], i: number): boolean {
	const header = lines[i];
	if (header === undefined || header.trim() === "" || /^ {4,}/.test(header)) return false;
	if (!header.includes("|")) return false;
	const align = isAlignRow(lines[i + 1] ?? "");
	if (!align) return false;
	return splitTableRow(header).cells.length === align.length;
}

function splitParagraph(para: string): Array<{ text: string; table: boolean }> {
	const lines = para.split("\n");
	const out: Array<{ text: string; table: boolean }> = [];
	let start = 0;
	let i = 0;
	const push = (end: number, table: boolean) => {
		if (end > start) out.push({ text: lines.slice(start, end).join("\n"), table });
	};
	while (i < lines.length) {
		if (isTableStart(lines, i)) {
			push(i, false);
			let j = i + 2; // header + delimiter row
			while (j < lines.length && lines[j]?.trim() !== "" && !startsNewBlock(lines[j] ?? "")) j++;
			start = i;
			push(j, true);
			i = j;
			start = j;
		} else {
			i++;
		}
	}
	push(lines.length, false);
	return out;
}

// splitCode and reassemble both call this, so part indexes can never desync.
function splitProseChunks(prose: string): ProseChunk[] {
	const out: ProseChunk[] = [];
	prose.split(/\n\s*\n/).forEach((para, paraIdx) => {
		splitParagraph(para).forEach((c, i) => {
			out.push({ ...c, para: paraIdx, gap: i === 0 ? (paraIdx === 0 ? "" : "\n\n") : "\n" });
		});
	});
	return out;
}

export function splitCode(text: string): { parts: string[]; blocks: string[]; tables: boolean[] } {
	const rawParts: string[] = [];
	const blocks: string[] = [];
	const re = /```[\s\S]*?```/g;
	let last = 0;
	let m: RegExpExecArray | null;
	m = re.exec(text);
	while (m !== null) {
		if (m.index > last) rawParts.push(text.slice(last, m.index));
		blocks.push(m[0]);
		last = m.index + m[0].length;
		m = re.exec(text);
	}
	if (last < text.length) rawParts.push(text.slice(last));
	const parts: string[] = [];
	const tables: boolean[] = [];
	for (const raw of rawParts) {
		for (const c of splitProseChunks(sliceEdges(raw).core)) {
			parts.push(c.text);
			tables.push(c.table);
		}
	}
	return { parts, blocks, tables };
}

// Replace only cell text; the alignment row is copied byte-identical.
export function rebuildTable(block: string, trans: Map<string, string>): string {
	return block
		.split("\n")
		.map((line, row) => {
			if (row === 1 || line.trim() === "") return line;
			const { leading, trailing, cells } = splitTableRow(line);
			// A raw pipe inside translated text would add a column.
			const next = cells.map((cell, col) => (trans.get(`${row}:${col}`) ?? cell).replace(/(?<!\\)\|/g, "\\|"));
			return `${leading ? "| " : ""}${next.join(" | ")}${trailing ? " |" : ""}`;
		})
		.join("\n");
}

// A translated list dropped right after a list in the original merges into
// it, so the renderer keeps counting (1, 2 → 3, 4). A different bullet or
// delimiter starts a fresh list; the TUI numbers lists from its own counter,
// so on screen the marker looks the same.
const listMarker = /^(\s*)(?:(\d{1,9})([.)])|([-*+]))(\s+)/;
export function keepListsApart(block: string, before: string): string {
	const tail =
		before
			.trimEnd()
			.split(/\n\s*\n/)
			.pop() ?? "";
	const first = block.split("\n").find((l) => l.trim() !== "");
	if (!first) return block;
	const f = first.match(listMarker);
	if (!f) return block;
	// Only the last block matters: earlier ones are closed by a blank line.
	const indent = f[1]?.length ?? 0;
	let p: RegExpMatchArray | null = null;
	for (const line of tail.split("\n")) {
		const hit = line.match(listMarker);
		// A trailing nested bullet must not hide its parent ordered list.
		if (hit && hit[1]?.length === indent) p = hit;
	}
	if (!p) return block;
	const ordered = f[3] !== undefined;
	const fCh = f[3] ?? f[4];
	if (ordered !== (p[3] !== undefined) || fCh !== (p[3] ?? p[4]) || fCh === undefined) return block;
	const next = ordered ? (fCh === "." ? ")" : ".") : fCh === "-" ? "*" : "-";
	return block
		.split("\n")
		.map((line) => {
			const m = line.match(listMarker);
			if (!m || m[1]?.length !== indent || (m[3] ?? m[4]) !== fCh) return line;
			return `${m[1]}${m[2] ?? ""}${next}${m[5]}${line.slice(m[0].length)}`;
		})
		.join("\n");
}

// Prepend a quote glyph to every line of the translation (originals are
// never touched — this only runs on the translation string). The glyph goes
// AFTER any markdown marker (##, -, 1., >, task box) so headings, lists and
// quotes still parse; a leading » would make the whole line plain text.
const mdMarker = /^(\s*(?:>\s*)*(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?)/;
const hrLine = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
export function quotePrefix(t: string): string {
	return t
		.split("\n")
		.map((line) => {
			if (line.trim() === "" || hrLine.test(line)) return line;
			const m = line.match(mdMarker);
			const at = m ? (m[1]?.length ?? 0) : 0;
			return `${line.slice(0, at)}» ${line.slice(at)}`;
		})
		.join("\n");
}

// Rebuild text from parts and blocks, walking the original fence structure.
export function reassemble(text: string, blocks: string[], byPart: Map<number, string>): string {
	let out = "";
	let partIdx = 0;
	let blockIdx = 0;
	const re = /```[\s\S]*?```/g;
	let last = 0;
	let m: RegExpExecArray | null;
	const emitProse = (prose: string) => {
		const { lead, core, trail } = sliceEdges(prose);
		const chunks = splitProseChunks(core);
		const paras: ProseChunk[][] = [];
		for (const c of chunks) {
			const group = paras[c.para] ?? [];
			group.push(c);
			paras[c.para] = group;
		}
		let body = "";
		let transAtEnd = false;
		for (const group of paras) {
			if (!group) continue;
			let trans = "";
			for (const c of group) {
				body += c.gap + c.text;
				const t = byPart.get(partIdx++);
				// A translated table must stay raw markdown; a » prefix on every
				// row would stop the TUI from parsing it as a table.
				// Blank line between translated chunks so a table followed by a
				// block start cannot swallow the » lines as extra rows.
				if (t) {
					const block = c.table ? t : quotePrefix(t);
					trans += `${trans ? "\n\n" : ""}${keepListsApart(block, trans || out + body)}`;
				}
			}
			if (trans) {
				body += `\n\n${trans}`;
				transAtEnd = true;
			} else transAtEnd = false;
		}
		// A fence only parses at line start: restore the original blank line when
		// a translation now sits between the prose and the block that follows it.
		out += lead + body + (transAtEnd && trail === "\n" ? "\n\n" : trail);
	};
	m = re.exec(text);
	while (m !== null) {
		if (m.index > last) emitProse(text.slice(last, m.index));
		out += blocks[blockIdx++] ?? m[0];
		last = m.index + m[0].length;
		m = re.exec(text);
	}
	if (last < text.length) emitProse(text.slice(last));
	return out;
}
