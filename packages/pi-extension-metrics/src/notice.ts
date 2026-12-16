/**
 * Notice presentation: draws notices as a colored message block in the session area with a
 * `[metrics]` source tag. Ported from pi-extensions-i18n minus the parts pi-metrics never uses
 * (multi-locale tags, details lines, click-to-expand).
 *
 * The entry type string MUST stay `pi-extensions-notice`: old sessions persist notices under that
 * type, and /resume only re-renders them if the migrated renderer registers the same name.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";

/** Entry type shared with all historical pi-extensions notices. */
export const NOTICE_ENTRY_TYPE = "pi-extensions-notice";

/** Source label; short and unique so notices are easy to attribute in the session. */
const NOTICE_TAG = "metrics";
/** Tag color: muted on purpose — attribution comes from the tag text, not from color. */
const NOTICE_TAG_COLOR = "muted";

/** Notice block background: same theme color pi uses for extension messages. */
const NOTICE_BACKGROUND_COLOR = "customMessageBg";
const NOTICE_PADDING_X = 1;
const NOTICE_PADDING_Y = 0;

type NoticeLevel = "info" | "warning" | "error";

/** Body color by level: warning yellow, error red, info uses the extension-message body color. */
type NoticeBodyColor = "warning" | "error" | "customMessageText";

function noticeBodyColor(level: NoticeLevel): NoticeBodyColor {
	if (level === "warning") return "warning";
	if (level === "error") return "error";
	return "customMessageText";
}

interface NoticeEntryData {
	tag: string;
	level: NoticeLevel;
	message: string;
}

/** Minimal UI surface notices need; structural so tests can fake it. */
interface NoticeContext {
	mode?: string;
	ui: {
		notify(message: string, level?: NoticeLevel): void;
	};
}

/** Pi capabilities captured by installNoticeRenderer; undefined until a TUI session wires them. */
let appendEntry: ExtensionAPI["appendEntry"] | undefined;

/**
 * Registers the entry renderer and remembers the appendEntry capability.
 * Notices sent outside tui mode (or after a failed append) fall back to ui.notify.
 */
export function installNoticeRenderer(pi: ExtensionAPI): void {
	pi.registerEntryRenderer<NoticeEntryData>(NOTICE_ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data;
		if (!data) return undefined;
		const box = new Box(NOTICE_PADDING_X, NOTICE_PADDING_Y, (text) => theme.bg(NOTICE_BACKGROUND_COLOR, text));
		const tag = theme.fg(NOTICE_TAG_COLOR, `[${data.tag}]`);
		const body = theme.fg(noticeBodyColor(data.level), data.message);
		box.addChild(new Text(`${tag} ${body}`, 0, 0));
		return box;
	});
	appendEntry = pi.appendEntry.bind(pi);
}

/** Test/reload helper: drops the captured capability. */
export function resetNoticeRenderer(): void {
	appendEntry = undefined;
}

/**
 * The single notice outlet. TUI sessions write a custom entry (rendered as the colored block,
 * never enters the LLM context); every other mode falls back to ui.notify.
 */
export function notifyWithSource(options: { ctx: NoticeContext; level: NoticeLevel; message: string }): void {
	const { ctx, level, message } = options;
	if (ctx.mode === "tui" && appendEntry !== undefined) {
		try {
			appendEntry<NoticeEntryData>(NOTICE_ENTRY_TYPE, { tag: NOTICE_TAG, level, message });
			return;
		} catch {
			// Fall through to ui.notify so the notice is never lost.
		}
	}
	ctx.ui.notify(`[${NOTICE_TAG}] ${message}`, level);
}
