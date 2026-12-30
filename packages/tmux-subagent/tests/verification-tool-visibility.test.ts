/**
 * Wiring: verificationEnabled false must hide the verification tool from the model (setActiveTools),
 * not just silence the gate. The project value arrives via pi.getSettings() at session_start, and
 * the /verification command flips visibility live. hiddenByUs bookkeeping: "on" only re-activates a
 * tool this module hid, never one a CLI flag or another extension removed.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resolveVerification, setProjectVerification, setSessionVerification } from "../src/core/config";
import { setupVerificationSettings } from "../src/tools/verification-settings";
import { type GateEnv, useGateEnv, writeGateConfig } from "./gate-env";

let env: GateEnv;

beforeEach(() => {
	env = useGateEnv({});
});

afterEach(() => {
	setSessionVerification(undefined);
	setProjectVerification(undefined);
	env.restore();
});

interface MockHarness {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	active: () => string[];
	notices: string[];
	fireSessionStart: () => Promise<void>;
	runCommand: (args: string) => Promise<void>;
	setMerged: (enabled: boolean | undefined) => void;
}

function mockPi(initialActive: string[], merged: boolean | undefined): MockHarness {
	let activeTools = [...initialActive];
	let mergedValue = merged;
	const lifecycle = new Map<string, ((...a: unknown[]) => unknown)[]>();
	let commandHandler: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
	const notices: string[] = [];
	const subscribe = (ch: string, h: (...a: unknown[]) => unknown) => {
		const l = lifecycle.get(ch) ?? [];
		l.push(h);
		lifecycle.set(ch, l);
	};
	const ctx = {
		ui: {
			notify: (m: string) => notices.push(m),
			setStatus: () => {},
			theme: { fg: (_k: string, s: string) => s },
		},
	} as unknown as ExtensionContext;
	const pi = {
		registerCommand: (_name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
			commandHandler = def.handler;
		},
		on: (ch: string, h: (...a: unknown[]) => unknown) => subscribe(ch, h),
		getSettings: () => ({
			piKit: mergedValue === undefined ? undefined : { tmuxsubagent: { verificationEnabled: mergedValue } },
		}),
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			activeTools = [...names];
		},
	} as unknown as ExtensionAPI;
	return {
		pi,
		ctx,
		active: () => [...activeTools],
		notices,
		async fireSessionStart() {
			for (const h of lifecycle.get("session_start") ?? []) await h({}, ctx);
		},
		async runCommand(args: string) {
			if (!commandHandler) throw new Error("command not registered");
			await commandHandler(args, ctx);
		},
		setMerged(enabled: boolean | undefined) {
			mergedValue = enabled;
		},
	};
}

describe("verification tool visibility", () => {
	test("session_start with merged false hides the tool", async () => {
		const h = mockPi(["read", "bash", "verification"], false);
		setupVerificationSettings(h.pi);
		await h.fireSessionStart();
		expect(h.active()).toEqual(["read", "bash"]);
	});

	test("session_start with merged true leaves the active set untouched", async () => {
		const h = mockPi(["read", "bash", "verification"], true);
		setupVerificationSettings(h.pi);
		await h.fireSessionStart();
		expect(h.active()).toEqual(["read", "bash", "verification"]);
	});

	test("merged undefined (no piKit section) does not hide the tool", async () => {
		const h = mockPi(["read", "bash", "verification"], undefined);
		setupVerificationSettings(h.pi);
		await h.fireSessionStart();
		expect(h.active()).toEqual(["read", "bash", "verification"]);
	});

	test("/verification off hides the tool, /verification on brings it back", async () => {
		const h = mockPi(["read", "bash", "verification"], true);
		setupVerificationSettings(h.pi);
		await h.fireSessionStart();

		await h.runCommand("off");
		expect(h.active()).toEqual(["read", "bash"]);

		await h.runCommand("on");
		expect(h.active()).toEqual(["read", "bash", "verification"]);
	});

	test("/verification on does not resurrect a tool it did not hide", async () => {
		const h = mockPi(["read", "bash"], true); // verification absent for other reasons
		setupVerificationSettings(h.pi);
		await h.fireSessionStart();

		await h.runCommand("off");
		expect(h.active()).toEqual(["read", "bash"]);
		await h.runCommand("on");
		expect(h.active()).toEqual(["read", "bash"]); // hiddenByUs was never set
	});

	test("a later session_start re-reads the merged value", async () => {
		const h = mockPi(["read", "bash", "verification"], false);
		setupVerificationSettings(h.pi);
		await h.fireSessionStart();
		expect(h.active()).toEqual(["read", "bash"]);

		h.setMerged(true);
		await h.fireSessionStart();
		expect(h.active()).toEqual(["read", "bash", "verification"]);
	});

	test("--global on with a project override stays hidden and says so", async () => {
		const h = mockPi(["read", "bash", "verification"], false);
		setupVerificationSettings(h.pi);
		await h.fireSessionStart();
		expect(h.active()).toEqual(["read", "bash"]);

		await h.runCommand("on --global");
		expect(h.active()).toEqual(["read", "bash"]); // project still says off
		expect(h.notices.some((m) => m.includes("project .pi/settings.json still keeps it off"))).toBe(true);
	});
});

describe("verification scope attribution", () => {
	// pi.getSettings() is global+project merged, so a value that only exists in the global file must
	// not be labelled "project" — otherwise the status bar reads (project) with no project settings.
	test("merged value equal to the global file's is global, not project", async () => {
		env = useGateEnv({ verificationEnabled: true });
		const h = mockPi(["read", "bash", "verification"], true);
		setupVerificationSettings(h.pi);
		await h.fireSessionStart();
		expect(resolveVerification().scope).toBe("global");
	});

	test("merged value differing from the global file's is project", async () => {
		env = useGateEnv({ verificationEnabled: false });
		const h = mockPi(["read", "bash"], true);
		setupVerificationSettings(h.pi);
		await h.fireSessionStart();
		const cfg = resolveVerification();
		expect(cfg.enabled).toBe(true);
		expect(cfg.scope).toBe("project");
	});

	test("global file unset (default on) with merged true is global", async () => {
		writeGateConfig(env, {});
		const h = mockPi(["read", "bash", "verification"], true);
		setupVerificationSettings(h.pi);
		await h.fireSessionStart();
		expect(resolveVerification().scope).toBe("global");
	});
});
