const MIN_CHUNK_CHARS = 12;

const MIN_WORDS = 3;

const MAX_CARRY_CHARS = 4_000;

const MAX_SAMPLE_CHARS = 200_000;

function normalize(sentence: string): string {
	return sentence
		.toLowerCase()
		.replace(/[\s'".,;:!?`*_\-—()[\]{}]/g, "")
		.trim();
}

function qualifies(normalizedChunk: string, raw: string): boolean {
	if (normalizedChunk.length < MIN_CHUNK_CHARS) return false;
	// Count raw words: normalization removes the spaces.
	const words = raw.toLowerCase().match(/[a-z]{3,}/g) ?? [];
	if (words.length >= MIN_WORDS) return true;
	// CJK has no spaces; other non-Latin scripts are not covered.
	const cjk = normalizedChunk.match(/[\u4e00-\u9fff]{6,}/g) ?? [];
	return cjk.length > 0;
}

export class ThinkingLoopDetector {
	private readonly maxrep: number;
	private readonly counts = new Map<string, number>();
	private carry = "";
	private total = 0;

	constructor(maxrep: number) {
		this.maxrep = maxrep;
	}

	observe(delta: string): number {
		if (this.maxrep <= 0) return 0;
		const buf = this.carry + delta;
		const parts = buf.split(/(?<=[.!?。])\s+/);
		const endsSentence = /(?<=[.!?。])\s+$/.test(buf);
		this.carry = endsSentence ? "" : (parts[parts.length - 1] ?? "").slice(-MAX_CARRY_CHARS);
		const complete = endsSentence ? parts : parts.slice(0, -1);
		for (const part of complete) {
			const chunk = normalize(part);
			if (!qualifies(chunk, part)) continue;
			this.total += chunk.length;
			if (this.total > MAX_SAMPLE_CHARS) return this.max();
			this.counts.set(chunk, (this.counts.get(chunk) ?? 0) + 1);
		}
		return this.max();
	}

	private max(): number {
		let max = 0;
		for (const n of this.counts.values()) if (n > max) max = n;
		return max;
	}
}
