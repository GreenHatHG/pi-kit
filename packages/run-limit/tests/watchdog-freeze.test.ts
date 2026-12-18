import { describe, expect, it } from "vitest";
import { rt, settle, setup, streamFor, teardown, toolFor } from "./helpers/runtime";

describe("run-limit watchdog-freeze semantics", () => {
	it("REGRESSION: time inside the watchdog decision window (nudge → continuation) is excluded, not reset", async () => {
		await setup({ runlimit: { maxrunMinutes: 70 } });
		await streamFor(30 * 60_000); // 30min real work
		// watchdog nudge opens the decision window; its check turn burns 30min of generation
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:nudge", content: "check", display: true },
		});
		await streamFor(30 * 60_000);
		// continuation closes the window: real work resumes
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:continuation", content: "keep going", display: true },
		});
		await streamFor(45 * 60_000); // 75min counted (nudge turn excluded) >= 70min -> fires
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const content = rt.sentMessages[0]!.message.content as string;
		// counted work = 30 + 45 = 75min, nudge turn's 30min excluded
		const m75 = Number(content.match(/run for (\d+) minutes/)![1]);
		expect(m75).toBeGreaterThanOrEqual(70);
		expect(m75).toBeLessThanOrEqual(76);
		teardown();
	});

	it("nudge does not reset accumulated work; stopped also unfreezes", async () => {
		await setup({ runlimit: { maxrunMinutes: 65 } });
		await streamFor(30 * 60_000);
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:nudge", content: "check", display: true },
		});
		await streamFor(90 * 60_000); // frozen, no accumulation
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:stopped", content: "", display: true },
		});
		await streamFor(40 * 60_000); // 70min counted (frozen turn excluded) >= 65 -> fires
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const m70 = Number((rt.sentMessages[0]!.message.content as string).match(/run for (\d+) minutes/)![1]);
		expect(m70).toBeGreaterThanOrEqual(65);
		expect(m70).toBeLessThanOrEqual(71);
		teardown();
	});

	it("tool calls inside the decision window do not count", async () => {
		await setup({ runlimit: { maxrunMinutes: 60 } });
		await streamFor(30 * 60_000);
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:nudge", content: "check", display: true },
		});
		await toolFor(90 * 60_000); // frozen -> not counted
		await rt.emit("message_start", {
			message: { role: "custom", customType: "pi-watchdog:continuation", content: "go", display: true },
		});
		await streamFor(35 * 60_000); // 65min counted (frozen tool excluded) >= 60 -> fires
		await settle();
		expect(rt.sentMessages).toHaveLength(1);
		const m65 = Number((rt.sentMessages[0]!.message.content as string).match(/run for (\d+) minutes/)![1]);
		expect(m65).toBeGreaterThanOrEqual(60);
		expect(m65).toBeLessThanOrEqual(66);
		teardown();
	});
});
