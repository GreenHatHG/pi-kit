/**
 * /verification session scope: the default toggle must die with the session (module state only,
 * settings.json untouched), --global is the only path that writes settings.json. resolve reads the
 * session override first, then falls back to disk, then to the default (on).
 */

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resolveVerification, setSessionVerification, writeVerificationConfig } from "../src/core/config";
import { type GateEnv, useGateEnv } from "./gate-env";

let env: GateEnv;

beforeEach(() => {
	env = useGateEnv({});
});

afterEach(() => {
	setSessionVerification(undefined);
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
