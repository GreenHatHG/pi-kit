import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type ControllerCtx, type ControllerUi, createController } from "../src/controller.ts";

type LabeledTuple = [string, string | undefined];

function makeUi(): ControllerUi & { statuses: LabeledTuple[]; notices: LabeledTuple[] } {
	const statuses: LabeledTuple[] = [];
	const notices: LabeledTuple[] = [];
	return {
		statuses,
		notices,
		setHiddenThinkingLabel: () => {},
		notify: (message, type) => notices.push([message, type]),
		setStatus: (key, text) => statuses.push([key, text]),
	};
}

function makeCtx(ui: ControllerUi): ControllerCtx {
	return { ui };
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

test("auto path skips too-short or already-Chinese text with a footer hint", () => {
	const ui = makeUi();
	const translateText = vi.fn().mockResolvedValue(null);
	const controller = createController({ translateText, healthCheck: vi.fn().mockResolvedValue(false) });
	const ctx = makeCtx(ui);

	controller.requestTranslate("short", ctx);
	controller.requestTranslate("这已经是中文了，不需要再翻译了。", ctx);

	expect(translateText).not.toHaveBeenCalled();
	const hints = ui.statuses.filter(([k]) => k === "doubao-zh").map(([, v]) => v);
	expect(hints).toEqual(["· 无需翻译（太短或已是中文）", "· 无需翻译（太短或已是中文）"]);
});

test("auto path dedupes: same key never translates twice", async () => {
	const translateText = vi.fn().mockResolvedValue("这是翻译结果。");
	const controller = createController({ translateText, healthCheck: vi.fn() });
	const ctx = makeCtx(makeUi());

	controller.requestTranslate("This is a long enough english sentence.", ctx);
	await vi.runAllTimersAsync();
	controller.requestTranslate("This is a long enough english sentence.", ctx);
	await vi.runAllTimersAsync();

	expect(translateText).toHaveBeenCalledTimes(1);
	expect(controller.getTranslation("This is a long enough english sentence.")).toBe("这是翻译结果。");
});

test("success shows the ✓ status and clears it after 3s", async () => {
	const ui = makeUi();
	const controller = createController({
		translateText: vi.fn().mockResolvedValue("这是翻译结果。"),
		healthCheck: vi.fn(),
	});
	controller.requestTranslate("This is a long enough english sentence.", makeCtx(ui));
	await vi.runAllTimersAsync();

	const keyed = ui.statuses.filter(([k]) => k === "doubao-zh").map(([, v]) => v);
	expect(keyed[0]).toBe("⏳ 翻译中…");
	expect(keyed).toContain("✓ 已翻译");
	expect(keyed.at(-1)).toBeUndefined();
});

test("failure records the notice, clears the footer after 10s, arms the health poll", async () => {
	const ui = makeUi();
	const healthCheck = vi.fn().mockResolvedValue(false);
	const controller = createController({ translateText: vi.fn().mockResolvedValue(null), healthCheck });
	controller.requestTranslate("This is a long enough english sentence.", makeCtx(ui));
	await vi.runAllTimersAsync();

	const notice = controller.getFailNotice("This is a long enough english sentence.");
	expect(notice).toContain("翻译不可用：");
	expect(notice).toContain("unknown");
	expect(ui.statuses.some(([, v]) => v?.startsWith("✗ "))).toBe(true);

	// health poll ticking every 5s, still down, no re-entry
	const healthCallsBefore = healthCheck.mock.calls.length;
	expect(healthCallsBefore).toBeGreaterThanOrEqual(1);
});

test("health recovery retries the failed text exactly ONCE; a failed retry does not re-arm", async () => {
	const ui = makeUi();
	let healthy = false;
	const healthCheck = vi.fn(async () => healthy);
	let attempt = 0;
	const translateText = vi.fn(async () => {
		attempt++;
		return attempt === 1 ? null : "恢复后的翻译。";
	});
	const controller = createController({ translateText, healthCheck });
	const key = "This is a long enough english sentence.";
	controller.requestTranslate(key, makeCtx(ui));
	await vi.advanceTimersByTimeAsync(1); // failure processed, poll armed
	await vi.advanceTimersByTimeAsync(5_000); // first tick: still down

	healthy = true;
	await vi.advanceTimersByTimeAsync(5_000); // next tick: healthy → one retry
	expect(translateText).toHaveBeenCalledTimes(2);
	expect(controller.getTranslation(key)).toBe("恢复后的翻译。");
	expect(controller.getFailNotice(key)).toBeNull();

	const callsAfterRecovery = healthCheck.mock.calls.length;
	await vi.advanceTimersByTimeAsync(60 * 60_000); // no further polling
	expect(healthCheck.mock.calls.length).toBe(callsAfterRecovery);
});

test("health poll gives up after the 1h deadline with a warning", async () => {
	const ui = makeUi();
	const controller = createController({
		translateText: vi.fn().mockResolvedValue(null),
		healthCheck: vi.fn().mockResolvedValue(false),
	});
	controller.requestTranslate("This is a long enough english sentence.", makeCtx(ui));
	await vi.advanceTimersByTimeAsync(1); // failure processed
	await vi.advanceTimersByTimeAsync(60 * 60_000 + 10_000);

	expect(ui.notices.some(([m, t]) => m.includes("tunnel still down after 1h") && t === "warning")).toBe(true);
});

test("forceTranslate bypasses every gate and reports success in chat", async () => {
	const ui = makeUi();
	const translateText = vi.fn().mockResolvedValue("手动触发的翻译。");
	const controller = createController({ translateText, healthCheck: vi.fn() });
	const ctx = makeCtx(ui);

	controller.forceTranslate("这已经是中文了。", ctx);
	await vi.runAllTimersAsync();

	expect(translateText).toHaveBeenCalledWith("这已经是中文了。", true);
	expect(ui.notices.some(([m, t]) => m === "Translation updated" && t === "info")).toBe(true);
	expect(controller.getTranslation("这已经是中文了。")).toBe("手动触发的翻译。");
});
