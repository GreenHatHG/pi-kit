import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { installNoticeRenderer, NOTICE_ENTRY_TYPE, notifyWithSource, resetNoticeRenderer } from "../src/notice.ts";

type Renderer = (
	entry: { data?: unknown },
	options: { expanded?: boolean },
	theme: {
		fg(color: string, text: string): string;
		bg(color: string, text: string): string;
	},
) => unknown;

interface FakeUi {
	notices: Array<{ message: string; level: string | undefined }>;
	entries: Array<{ customType: string; data: unknown }>;
	renderer?: Renderer;
}

function createFakePi(): { pi: ExtensionAPI; ui: FakeUi } {
	const ui: FakeUi = { notices: [], entries: [] };
	const pi = {
		registerEntryRenderer(_type: string, renderer: Renderer) {
			ui.renderer = renderer;
		},
		appendEntry(customType: string, data?: unknown) {
			ui.entries.push({ customType, data });
		},
	} as unknown as ExtensionAPI;
	return { pi, ui };
}

test("the notice entry type stays compatible with historical pi-extensions notices", () => {
	expect(NOTICE_ENTRY_TYPE).toBe("pi-extensions-notice");
});

test("outside tui mode the notice falls back to ui.notify with the metrics tag", () => {
	const { pi, ui } = createFakePi();
	installNoticeRenderer(pi);
	const ctx = {
		ui: { notify: (message: string, level?: string | undefined) => ui.notices.push({ message, level: level }) },
	};

	notifyWithSource({ ctx, level: "warning", message: "test message" });
	expect(ui.notices).toEqual([{ message: "[metrics] test message", level: "warning" }]);
	expect(ui.entries).toEqual([]);
	resetNoticeRenderer();
});

test("in tui mode the notice appends an entry rendered as a colored block with the tag", () => {
	const { pi, ui } = createFakePi();
	installNoticeRenderer(pi);
	const backgrounds: string[] = [];
	const ctx = { mode: "tui", ui: { notify: () => {} } };

	notifyWithSource({ ctx, level: "info", message: "TPS 55.3 tok/s" });
	expect(ui.entries).toEqual([
		{ customType: "pi-extensions-notice", data: { tag: "metrics", level: "info", message: "TPS 55.3 tok/s" } },
	]);
	expect(ui.notices).toEqual([]);

	const box = ui.renderer!(
		{ data: ui.entries[0]!.data },
		{},
		{
			fg: (_color, text) => text,
			bg: (color, text) => {
				backgrounds.push(color);
				return text;
			},
		},
	) as { render(width: number): string[] };
	const lines = box.render(80).join("\n");
	expect(lines).toContain("[metrics] TPS 55.3 tok/s");
	// The Box paints every rendered line; all paints must use the extension-message background.
	expect(backgrounds.length).toBeGreaterThan(0);
	expect(backgrounds.every((color) => color === "customMessageBg")).toBe(true);
	resetNoticeRenderer();
});
