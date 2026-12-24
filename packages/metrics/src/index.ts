/**
 * pi-metrics entry: elapsed-time spinner plus an on-stop TPS/TTFT/cost summary line.
 *
 * Trimmed migration of maplezzk's pi-metrics: only the paths this setup actually runs —
 * the `on-stop` display (default config), spinner clock, `tps` session entries, restore on
 * /resume. Dropped on purpose: the `live` per-turn display, the /config:metrics command and
 * config writing, neuralwatt energy billing, and the i18n dependency (strings are hardcoded).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readKitConfig } from "./config.ts";
import { createStampFormatter } from "./format-utils.ts";
import { installNoticeRenderer } from "./notice.ts";
import tpsExtension from "./tps.ts";
import turnElapsed, { createElapsedTracker } from "./turn-elapsed.ts";

export default function piMetrics(pi: ExtensionAPI): void {
	installNoticeRenderer(pi);
	const config = readKitConfig();
	if (!config.enabled) return;

	// Both modules share one run clock: the spinner duration and the summary line cover the same run.
	const tracker = createElapsedTracker();
	// Per-turn lines, summary lines, and restore share one smart-date stamp so the date only
	// repeats when the day changes.
	const stamp = createStampFormatter();
	turnElapsed(pi, { tracker });
	tpsExtension(pi, { tracker, stamp });
}
