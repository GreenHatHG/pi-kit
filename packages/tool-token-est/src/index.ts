/**
 * Appends one TUI-only stats entry per tool result (estimated tokens + chars).
 * Listens on `turn_end` — the first point where every tool result of the turn is persisted —
 * and renders via `registerEntryRenderer`: works for every tool, never enters the LLM context
 * (`appendEntry` data is not sent to the model), and survives /resume.
 */

import type { ExtensionAPI, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { formatStatsLine, measureToolResult, type ToolResultStats } from "./stats.ts";

/** Custom session entry type used for one stats line per tool result. */
export const TOOL_STATS_ENTRY_TYPE = "tool-token-est";

/** Source label shown before the stats; names what the numbers describe. */
export const STATS_TAG = "tool result";

/** Colors/padding mirror the pi-metrics notice: full-width `customMessageBg` block, muted tag, one line tall. */
const STATS_BACKGROUND_COLOR = "customMessageBg";
const STATS_TAG_COLOR = "muted";
const STATS_BODY_COLOR = "customMessageText";
const STATS_PADDING_X = 1;
const STATS_PADDING_Y = 0;

export interface ToolStatsEntryData extends ToolResultStats {
	toolName?: string | undefined;
	toolCallId?: string | undefined;
}

/** Structural subset of a tool result message we need for measuring. */
export interface MeasurableToolResult {
	toolName?: string | undefined;
	toolCallId?: string | undefined;
	content?: ReadonlyArray<{ type: string; text?: string }> | undefined;
}

/** Build the persisted payload for one tool result. */
export function buildStatsEntry(result: MeasurableToolResult): ToolStatsEntryData {
	return {
		...measureToolResult(result),
		toolName: result.toolName,
		toolCallId: result.toolCallId,
	};
}

export default function toolTokenEst(pi: ExtensionAPI) {
	pi.registerEntryRenderer<ToolStatsEntryData>(TOOL_STATS_ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data;
		if (!data) return undefined;
		const box = new Box(STATS_PADDING_X, STATS_PADDING_Y, (text) => theme.bg(STATS_BACKGROUND_COLOR, text));
		box.addChild(
			new Text(
				`${theme.fg(STATS_TAG_COLOR, `[${STATS_TAG}]`)} ${theme.fg(STATS_BODY_COLOR, formatStatsLine(data))}`,
				0,
				0,
			),
		);
		return box;
	});

	pi.on("turn_end", (event: TurnEndEvent, ctx) => {
		// Display entries are TUI-only so headless runs stay clean.
		if (ctx.mode !== "tui") return;

		for (const result of event.toolResults ?? []) {
			pi.appendEntry<ToolStatsEntryData>(TOOL_STATS_ENTRY_TYPE, buildStatsEntry(result));
		}
	});
}
