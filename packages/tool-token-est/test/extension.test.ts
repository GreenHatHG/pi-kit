import { expect, test } from "vitest";
import toolTokenEst, { buildStatsEntry, TOOL_STATS_ENTRY_TYPE } from "../src/index";

interface RenderedComponent {
	render(width: number): string[];
}

interface FakePi {
	handlers: Map<string, (event: unknown, ctx: unknown) => unknown>;
	entries: Array<{ customType: string; data: unknown }>;
	renderer?:
		| ((entry: { data?: unknown }, options: { expanded: boolean }, theme: unknown) => RenderedComponent | undefined)
		| undefined;
}

function createFakePi(): FakePi {
	const fake: FakePi = {
		handlers: new Map(),
		entries: [],
	};

	const pi = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			fake.handlers.set(event, handler);
		},
		registerEntryRenderer(_type: string, renderer: FakePi["renderer"]) {
			fake.renderer = renderer;
		},
		appendEntry(customType: string, data: unknown) {
			fake.entries.push({ customType, data });
		},
	};

	toolTokenEst(pi as never);
	return fake;
}

test("buildStatsEntry carries size and tool identity", () => {
	const data = buildStatsEntry({
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: "x".repeat(400) }],
	});
	expect(data.textChars).toBe(400);
	// 400 repeated chars are very compressible: 50 tokens under o200k_base
	expect(data.tokens).toBe(50);
	expect(data.imageCount).toBe(0);
	expect(data.toolName).toBe("read");
	expect(data.toolCallId).toBe("call-1");
});

test("turn_end appends one stats entry per tool result", () => {
	const { handlers, entries } = createFakePi();
	const handler = handlers.get("turn_end");
	expect(handler).toBeDefined();

	handler?.(
		{
			toolResults: [
				{ toolCallId: "1", toolName: "read", content: [{ type: "text", text: "x".repeat(400) }] },
				{ toolCallId: "2", toolName: "web_research", content: [{ type: "text", text: "hi" }] },
			],
		},
		{ mode: "tui" },
	);

	expect(entries.length).toBe(2);
	expect(entries[0]?.customType).toBe(TOOL_STATS_ENTRY_TYPE);
	const first = entries[0]?.data as { toolName?: string } | undefined;
	const second = entries[1]?.data as { textChars?: number } | undefined;
	expect(first?.toolName).toBe("read");
	expect(second?.textChars).toBe(2);
});

test("turn_end does nothing outside TUI mode", () => {
	const { handlers, entries } = createFakePi();
	handlers.get("turn_end")?.({ toolResults: [{ content: [{ type: "text", text: "x" }] }] }, { mode: "print" });
	expect(entries.length).toBe(0);
});

test("turn_end tolerates turns without tool results", () => {
	const { handlers, entries } = createFakePi();
	handlers.get("turn_end")?.({ toolResults: [] }, { mode: "tui" });
	expect(entries.length).toBe(0);
});

test("entry renderer draws a [tool result] block with the stats line", () => {
	const { renderer } = createFakePi();
	expect(renderer).toBeDefined();

	const theme = {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
	};
	const component = renderer?.({ data: { textChars: 400, imageCount: 0, tokens: 100 } }, { expanded: false }, theme);
	expect(component).toBeDefined();
	const lines = component?.render(80) ?? [];
	expect(lines.length).toBe(1);
	expect(lines[0]?.trimEnd()).toMatch(/\[tool result\] ~100 tokens · 400 chars · o200k_base$/);
});

test("entry renderer paints the whole line with the message background", () => {
	const { renderer } = createFakePi();
	expect(renderer).toBeDefined();

	const painted: string[] = [];
	const theme = {
		fg: (_color: string, text: string) => text,
		bg: (color: string, text: string) => {
			painted.push(color);
			return text;
		},
	};
	const component = renderer?.({ data: { textChars: 4, imageCount: 2, tokens: 2401 } }, { expanded: false }, theme);
	expect(component).toBeDefined();
	expect((component?.render(80) ?? []).join("\n").trimEnd()).toMatch(
		/\[tool result\] ~2.4k tokens · 4 chars · o200k_base · 2 images$/,
	);
	expect(painted.length).toBeGreaterThanOrEqual(1);
	expect(painted.every((color) => color === "customMessageBg")).toBe(true);
});

test("entry renderer returns undefined without data", () => {
	const { renderer } = createFakePi();
	expect(renderer).toBeDefined();
	expect(renderer?.({ data: undefined }, { expanded: false }, { fg: (_c: string, t: string) => t })).toBeUndefined();
});
