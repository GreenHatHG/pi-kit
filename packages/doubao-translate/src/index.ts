/**
 * doubao-translate — auto-translate assistant replies via doubao_hook.
 *
 * Design intent and trade-offs live in
 * docs/ai-context/handovers/doubao-translate/ (module map, refresh trick,
 * transport, batching). This file only wires pi events to the modules:
 *
 * - message_end → controller.requestTranslate (auto path, gated)
 * - /zh         → toggle display + backfill recent replies
 * - /translate  → force (re-)translate the latest visible reply
 * - markdown transformer → original + SEP + translation when /zh is on
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createController, refresh } from "./controller.ts";
import { SEP } from "./markdown.ts";
import { loadShowZh, saveShowZh } from "./state.ts";
import { createTranslator } from "./translate.ts";
import { healthCheck, translateProse } from "./transport.ts";

const BACKFILL_LIMIT = 20;

// Watchdog's control-plane call: bundled AFTER the final reply text in the
// same assistant message, so it must not disqualify that text. Real tool
// work does — its text blocks are mid-turn progress, never the final reply.
const CONTROL_PLANE_TOOLS = new Set(["watchdog_decide"]);

// Last text block of an assistant message = the final prose reply.
// allowToolCalls: manual /translate must reach text on tool-call messages
// too — the jumped-to point after /tree usually ends with a toolCall,
// and its last text block is still the reply shown on screen.
function lastTextOf(
	message: { content?: Array<{ type: string; text?: string; name?: string }> },
	allowToolCalls = false,
): string | undefined {
	if (!Array.isArray(message.content)) return undefined;
	if (!allowToolCalls && message.content.some((c) => c.type === "toolCall" && !CONTROL_PLANE_TOOLS.has(c.name ?? ""))) {
		return undefined;
	}
	for (let i = message.content.length - 1; i >= 0; i--) {
		const c = message.content[i];
		if (c?.type === "text" && c.text?.trim()) return c.text;
	}
	return undefined;
}

export default function (pi: ExtensionAPI) {
	let showZh = loadShowZh();
	const controller = createController({ translateText: createTranslator(translateProse).translateText, healthCheck });

	pi.on("message_end", async (event, ctx) => {
		if (event.message.role !== "assistant") return;
		if (event.message.stopReason === "aborted" || event.message.stopReason === "error") return;
		const text = lastTextOf(event.message);
		if (text) controller.requestTranslate(text, ctx);
	});

	pi.registerCommand("zh", {
		description: "Toggle Chinese translation under assistant replies",
		handler: async (_args, ctx) => {
			showZh = !showZh;
			ctx.ui.notify(showZh ? "中文翻译：开" : "中文翻译：关", "info");
			saveShowZh(showZh);
			// Backfill: translate recent assistant texts that have no translation yet.
			if (showZh) {
				try {
					// Visible path only: after /tree, abandoned-branch messages still sit
					// at the file tail and would win a getEntries() scan.
					const entries = ctx.sessionManager.buildContextEntries();
					const texts: string[] = [];
					for (const e of entries) {
						const msg = (e as { message?: { role?: string; content?: Array<{ type: string; text?: string }> } })
							.message;
						if (msg?.role !== "assistant") continue;
						const t = lastTextOf(msg);
						if (t) texts.push(t);
					}
					for (const t of texts.slice(-BACKFILL_LIMIT)) controller.requestTranslate(t, ctx);
				} catch {
					// session not readable; new replies will still translate
				}
			}
			refresh(ctx);
		},
	});

	// Manual trigger: (re-)translate the most recent assistant reply on demand.
	pi.registerCommand("translate", {
		description: "Manually translate the latest assistant reply to Chinese",
		handler: async (_args, ctx) => {
			let latest: string | undefined;
			try {
				// Visible path, not the whole file: after /tree the abandoned branch's
				// messages still sit at the file tail and would win a getEntries() scan.
				const entries = ctx.sessionManager.buildContextEntries();
				for (let i = entries.length - 1; i >= 0; i--) {
					const msg = (entries[i] as { message?: { role?: string; content?: Array<{ type: string; text?: string }> } })
						?.message;
					if (msg?.role !== "assistant") continue;
					// Manual trigger: translate what's on screen, tool calls or not.
					const t = lastTextOf(msg, true);
					if (t) {
						latest = t;
						break;
					}
				}
			} catch {
				// session not readable
			}
			if (!latest) {
				ctx.ui.notify("No assistant reply to translate", "warning");
				return;
			}
			if (!showZh) {
				showZh = true;
				saveShowZh(true);
			}
			controller.forceTranslate(latest, ctx);
			refresh(ctx);
		},
	});

	pi.registerMarkdownTransformer((markdown, { messageType, isStreaming }) => {
		if (!showZh || isStreaming || messageType !== "assistant") return markdown;
		const key = markdown.trim();
		const t = controller.getTranslation(key);
		// t already carries » prefixes (applied per paragraph in reassemble);
		// prefixing again HERE would put the icons on the original instead.
		if (t) return `${markdown.trimEnd()}\n\n${SEP}\n\n${t}`;
		// Latest failure only: one notice on screen at a time, with the time
		// and the real reason; success clears it.
		const fail = controller.getFailNotice(key);
		if (fail) {
			return `${markdown.trimEnd()}\n\n---\n\n*(${fail})*`;
		}
		return markdown;
	});
}
