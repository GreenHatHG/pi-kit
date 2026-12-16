import { mostlyCJK, reassemble, rebuildTable, splitCode, splitTableRow } from "./markdown.ts";
import { recordFailReason, type TranslateResult } from "./transport.ts";

export const MIN_LENGTH = 12;
// The AI channel translates prose far better than the machine channel, but
// it slows down near 9000 chars: keep every request body under this cap and
// split larger batches into two requests.
const AI_CHANNEL_MAX_CHARS = 9000;

// Doubao sometimes drops or merges a 【n】 marker. Retry those segments one by
// one (no marker needed for a single cell), then give up per segment.
// One entry sent to doubao. Table cells carry row/col so the reply can be
// stitched back into the original table instead of replacing it wholesale.
export type Unit = { partIdx: number; text: string; row?: number | undefined; col?: number | undefined };

// One part failed to come back from doubao. Italic + parens so it can't be
// mistaken for translation prose (same style as the notify fallback).
export const missingNotice = (n: number) => `*(translation unavailable: segment ${n} missing from response)*`;

export function buildRequest(units: Unit[]): { body: string | null; count: number } {
	if (units.length === 0) return { body: null, count: 0 };
	if (units.length === 1) return { body: units[0]?.text ?? null, count: 1 };
	const body = units.map((u, i) => `【${i + 1}】${u.text}`).join("\n\n");
	return { body, count: units.length };
}

// Split doubao's reply on 【n】 markers. Unmatched segments keep their slot
// but show the notice instead of a bogus translation. No retry.
// We join all prose chunks into ONE request with 【n】 markers and split the
// reply back on them. Doubao normalizes the fullwidth 【n】 to ASCII [n] (and
// sometimes 〔n〕), so the splitter accepts every bracket style it emits —
// matching only 【n】 finds zero markers and reports a bogus "unknown" failure.
const MARKER_RE = /[【〔[](\d+)[】〕\]]/g;

export function splitTranslation(reply: string, markerCount: number): string[] | null {
	const segs = new Map<number, string>();
	let lastN = 0;
	let lastIdx = 0;
	let m: RegExpExecArray | null = MARKER_RE.exec(reply);
	MARKER_RE.lastIndex = 0;
	while (m !== null) {
		if (lastN > 0) segs.set(lastN, reply.slice(lastIdx, m.index).trim());
		lastN = Number(m[1]);
		lastIdx = m.index + m[0].length;
		m = MARKER_RE.exec(reply);
	}
	if (lastN > 0) segs.set(lastN, reply.slice(lastIdx).trim());
	if (segs.size === 0) return null;
	const out: string[] = [];
	for (let n = 1; n <= markerCount; n++) out.push(segs.get(n) || missingNotice(n));
	return out;
}

// Split units into batches so every request body stays under the AI
// channel's slowdown cap (doubao summarizes instead of translating past
// it). Greedy in-order packing: units keep reply order so each batch's
// marker numbering follows the text flow. Marker + separator overhead is
// folded into the per-unit count (~8 chars) for slack. The cap is
// measured on the FINAL request body (post marker assembly), not on the
// per-unit estimate. A single unit over the cap has no safe split — never
// split mid-sentence (a cut sentence translates badly); fail with a notice.
export function chunkUnits(units: Unit[]): Unit[][] | null {
	const batches: Unit[][] = [];
	let cur: Unit[] = [];
	let curLen = 0;
	for (const u of units) {
		const unitLen = u.text.length + 8;
		if (cur.length > 0 && curLen + unitLen > AI_CHANNEL_MAX_CHARS) {
			batches.push(cur);
			cur = [];
			curLen = 0;
		}
		cur.push(u);
		curLen += unitLen;
	}
	if (cur.length > 0) batches.push(cur);
	for (const b of batches) {
		const bBody = buildRequest(b).body;
		if (!bBody || bBody.length >= AI_CHANNEL_MAX_CHARS) return null;
	}
	return batches;
}

// Run at most 5 in-flight requests; the server queues beyond that anyway,
// but staying under its own limit keeps its logs honest.
function createLimiter() {
	let active = 0;
	const queue: Array<() => void> = [];
	return function run<T>(fn: () => Promise<T>): Promise<T> {
		return new Promise<T>((resolve) => {
			const start = () => {
				active++;
				void fn().then((v) => {
					active--;
					queue.shift()?.();
					resolve(v);
				});
			};
			if (active < 5) {
				start();
			} else {
				queue.push(start);
			}
		});
	};
}

export interface Translator {
	// Pack units under the AI channel cap, one request per batch.
	// force (manual /translate): send every non-empty part — no length/CJK
	// gate, and an identical-output result is still shown, not dropped.
	translateText(text: string, force?: boolean): Promise<string | null>;
}

export function createTranslator(translate: (prose: string) => Promise<TranslateResult>): Translator {
	const semaphore = createLimiter();

	// One request per batch, batches serial: any failure aborts the rest (the
	// health-poll retry path handles recovery; don't burn quota on lost cause).
	// Returns one slot per unit — notice string for dropped markers, undefined
	// for a skipped slot — or null on failure (oversized segment included).
	async function translateBatches(units: Unit[]): Promise<Array<string | undefined> | null> {
		const batches = chunkUnits(units);
		if (!batches) {
			recordFailReason(`oversized segment > ${AI_CHANNEL_MAX_CHARS} chars (cannot split)`);
			return null;
		}
		const out: Array<string | undefined> = new Array(units.length);
		let offset = 0;
		for (const batch of batches) {
			const { body, count } = buildRequest(batch);
			if (!body) {
				offset += batch.length;
				continue;
			}
			const reply = (await semaphore(() => translate(body))).text;
			if (!reply) return null;
			if (count === 1) {
				out[offset] = reply;
			} else {
				const segs = splitTranslation(reply, count);
				if (!segs) return null; // markers lost entirely: show original, no retry
				segs.forEach((s, i) => {
					out[offset + i] = s;
				});
			}
			offset += batch.length;
		}
		return out;
	}

	async function fillMissing(missing: Unit[]): Promise<Map<number, string | null>> {
		const filled = new Map<number, string | null>();
		await Promise.all(
			missing.map(async (m, i) => {
				const t = (await semaphore(() => translate(m.text.trim()))).text;
				filled.set(i, t);
			}),
		);
		return filled;
	}

	async function translateText(text: string, force = false): Promise<string | null> {
		const { parts, blocks, tables } = splitCode(text);
		const units: Unit[] = [];
		parts.forEach((p, i) => {
			const core = p.trim();
			if (core.length === 0) return;
			if (tables[i]) {
				p.split("\n").forEach((line, row) => {
					if (row === 1 || line.trim() === "") return; // alignment row
					splitTableRow(line).cells.forEach((cell, col) => {
						if (!cell) return;
						if (!force && (mostlyCJK(cell) || !/[A-Za-z]/.test(cell))) return;
						units.push({ partIdx: i, text: cell, row, col });
					});
				});
				return;
			}
			if (force || (core.length >= MIN_LENGTH && !mostlyCJK(core))) {
				const part = parts[i];
				if (part !== undefined) units.push({ partIdx: i, text: part });
			}
		});
		if (units.length === 0) return null;
		const translated = await translateBatches(units);
		if (!translated) return null;
		// Map marker slots back onto parts; table cells land in their own map
		// so the table can be rebuilt with the original shape. Dropped
		// segments get retried.
		const byPart = new Map<number, string>();
		const cellTrans = new Map<number, Map<string, string>>();
		const missing: Unit[] = [];
		const putCell = (partIdx: number, row: number, col: number, t: string) => {
			let m = cellTrans.get(partIdx);
			if (!m) {
				m = new Map();
				cellTrans.set(partIdx, m);
			}
			m.set(`${row}:${col}`, t.replace(/\s*\n+\s*/g, " "));
		};
		units.forEach((u, i) => {
			const t = translated[i];
			if (t && !t.startsWith("*(translation unavailable")) {
				if (u.row !== undefined && u.col !== undefined) putCell(u.partIdx, u.row, u.col, t);
				else byPart.set(u.partIdx, t);
			} else {
				missing.push({ partIdx: u.partIdx, text: u.text, row: u.row, col: u.col });
			}
		});
		if (missing.length > 0) {
			const filled = await fillMissing(missing);
			filled.forEach((t, i) => {
				const m = missing[i];
				if (!m) return;
				if (!t) {
					// A table cell keeps its original text; prose shows the notice.
					if (m.row === undefined) byPart.set(m.partIdx, missingNotice(i + 1));
					return;
				}
				if (m.row !== undefined && m.col !== undefined) putCell(m.partIdx, m.row, m.col, t);
				else byPart.set(m.partIdx, t);
			});
		}
		for (const [partIdx, cells] of cellTrans) {
			const part = parts[partIdx];
			if (part !== undefined) byPart.set(partIdx, rebuildTable(part, cells));
		}
		const out = reassemble(text, blocks, byPart);
		if (!force && out.trim() === text.trim()) return null;
		return out;
	}

	return { translateText };
}
