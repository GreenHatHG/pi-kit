/**
 * Pure helpers for measuring and formatting tool-result size.
 * No pi imports, so the logic unit tests without the runtime.
 */

import { getEncoding, type Tiktoken } from "js-tiktoken";

/** Character budget pi uses when estimating the cost of an image block. */
export const ESTIMATED_IMAGE_CHARS = 4800;

// Loading the o200k_base ranks is slow; build the shared encoder only on first use.
let encoder: Tiktoken | undefined;
function getEncoder(): Tiktoken {
	encoder ??= getEncoding("o200k_base");
	return encoder;
}

interface ContentBlockLike {
	type: string;
	text?: string;
}

interface ToolResultLike {
	content?: ReadonlyArray<ContentBlockLike> | undefined;
}

export interface ToolResultStats {
	textChars: number;
	imageCount: number;
	/** Estimated tokens, using the o200k_base encoding (images count as 4800 chars). */
	tokens: number;
}

/** Mirrors pi's compaction accounting, so the TUI number matches what pi uses for context. */
export function measureToolResult(result: ToolResultLike | undefined): ToolResultStats {
	let textChars = 0;
	let imageCount = 0;
	const textParts: string[] = [];

	for (const block of result?.content ?? []) {
		if (block.type === "text") {
			if (block.text) {
				textParts.push(block.text);
				textChars += block.text.length;
			}
		} else if (block.type === "image") {
			imageCount += 1;
		}
	}

	// Joined with no separator: BPE merges across the seam can undercount by ≤1 token per
	// block — fine for a TUI estimate.
	const textTokens = getEncoder().encode(textParts.join(""), [], []).length;
	const imageTokens = imageCount * Math.ceil(ESTIMATED_IMAGE_CHARS / 4);

	return {
		textChars,
		imageCount,
		tokens: textTokens + imageTokens,
	};
}

/** Format a character count with thousands separators, e.g. `49152` -> `49,152`. */
export function formatChars(n: number): string {
	return n.toLocaleString("en-US");
}

/** Encoding name shown in the stats line so the estimate's source is clear. */
const ENCODING_LABEL = "o200k_base";

/** Compact token count, e.g. `942` -> `942`, `12288` -> `12.3k`, `1200000` -> `1.2M`. */
export function formatTokens(n: number): string {
	if (n < 1000) return String(n);
	const k = n / 1000;
	if (k < 100) return `${k.toFixed(1).replace(/\.0$/, "")}k`;
	if (n < 1_000_000) return `${Math.round(k)}k`;
	return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** Builds `~12.3k tokens · 49,152 chars · o200k_base`; the `[tool result]` label is added by the renderer. */
export function formatStatsLine(stats: ToolResultStats): string {
	const parts = [`~${formatTokens(stats.tokens)} tokens`, `${formatChars(stats.textChars)} chars`, ENCODING_LABEL];
	if (stats.imageCount > 0) {
		parts.push(`${stats.imageCount} image${stats.imageCount === 1 ? "" : "s"}`);
	}
	return parts.join(" · ");
}
