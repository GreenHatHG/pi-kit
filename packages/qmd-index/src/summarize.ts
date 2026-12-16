// `qmd embed` prints a progress bar with control sequences ([?25l, ]9;4;…) that this
// regex does not fully remove — but the `✓ Embedded` line still matches, so summaries
// stay correct and only the expanded raw output keeps bar noise.
export function stripAnsi(s: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping
	return s.replace(/\[[0-9;]*m/g, "");
}

export function tail(s: string, n = 400): string {
	return s.length <= n ? s : `…${s.slice(-n)}`;
}

// Regexes must match qmd's exact summary lines: update's
// `Indexed: N new, N updated, N unchanged, N removed`, embed's `✓ Embedded N/M chunks …`.
export function summarize(output: string): string {
	const clean = stripAnsi(output);
	const indexed = clean.match(/Indexed: (\d+) new, (\d+) updated, (\d+) unchanged, (\d+) removed/);
	const embedded = clean.match(/✓ Embedded (\d+)\/(\d+) chunks/);
	const parts: string[] = [];
	if (indexed) {
		const [, nw, up, , rm] = indexed;
		const counts = [`${nw} new`, `${up} updated`, `${rm} removed`].filter((p) => !p.startsWith("0 ")).join(", ");
		parts.push(`Files: ${counts || "no changes"}`);
	}
	if (embedded) {
		const [, n, total] = embedded;
		if (total === "0") {
			parts.push("Vectors: up to date");
		} else {
			const failed = Number(total) - Number(n);
			parts.push(`Vectors: ${n} added${failed > 0 ? `, ${failed} failed` : ""}`);
		}
	} else if (indexed) {
		parts.push("Vectors: up to date");
	}
	return parts.join(" · ") || "done";
}
