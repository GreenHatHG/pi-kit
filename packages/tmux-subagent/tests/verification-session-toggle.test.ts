/**
 * /verification scopes: the session toggle must die with the session (module state only,
 * settings.json untouched), the project value arrives from pi's merged settings at session_start,
 * and --global is the only path that writes settings.json. Precedence: session > project > disk.
 */

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	resolveVerification,
	setProjectVerification,
	setSessionVerification,
	writeVerificationConfig,
} from "../src/core/config";
import { type GateEnv, useGateEnv } from "./gate-env";

let env: GateEnv;

beforeEach(() => {
	env = useGateEnv({});
});

afterEach(() => {
	setSessionVerification(undefined);
	setProjectVerification(undefined);
	env.restore();
});

describe("verification session toggle", () => {
	test("no override, no disk key: default on, scope global", () => {
		const cfg = resolveVerification();
		expect(cfg.enabled).toBe(true);
		expect(cfg.scope).toBe("global");
	});

	test("session override wins over disk, scope session", () => {
		env = useGateEnv({ verificationEnabled: true });
		setSessionVerification(false);
		const cfg = resolveVerification();
		expect(cfg.enabled).toBe(false);
		expect(cfg.scope).toBe("session");
	});

	test("clearing the override falls back to disk", () => {
		env = useGateEnv({ verificationEnabled: false });
		setSessionVerification(true);
		expect(resolveVerification().enabled).toBe(true);
		setSessionVerification(undefined);
		const cfg = resolveVerification();
		expect(cfg.enabled).toBe(false);
		expect(cfg.scope).toBe("global");
	});

	test("--global write lands on disk and survives an override reset", () => {
		writeVerificationConfig({ enabled: false });
		setSessionVerification(undefined);
		const cfg = resolveVerification();
		expect(cfg.enabled).toBe(false);
		expect(cfg.scope).toBe("global");
	});
});

describe("verification project scope", () => {
	test("project false turns verification off, scope project", () => {
		setProjectVerification(false);
		const cfg = resolveVerification();
		expect(cfg.enabled).toBe(false);
		expect(cfg.scope).toBe("project");
	});

	test("project true overrides a global false", () => {
		env = useGateEnv({ verificationEnabled: false });
		setProjectVerification(true);
		const cfg = resolveVerification();
		expect(cfg.enabled).toBe(true);
		expect(cfg.scope).toBe("project");
	});

	test("project false overrides a global true", () => {
		env = useGateEnv({ verificationEnabled: true });
		setProjectVerification(false);
		const cfg = resolveVerification();
		expect(cfg.enabled).toBe(false);
		expect(cfg.scope).toBe("project");
	});

	test("session override beats the project value", () => {
		setProjectVerification(false);
		setSessionVerification(true);
		const cfg = resolveVerification();
		expect(cfg.enabled).toBe(true);
		expect(cfg.scope).toBe("session");
	});

	test("project undefined (unavailable or untrusted) falls back to disk", () => {
		env = useGateEnv({ verificationEnabled: false });
		setProjectVerification(undefined);
		const cfg = resolveVerification();
		expect(cfg.enabled).toBe(false);
		expect(cfg.scope).toBe("global");
	});
});
