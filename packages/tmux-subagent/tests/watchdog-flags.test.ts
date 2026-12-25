/**
 * The pane's watchdog contract travels as pi CLI flags. These tests pin the two things that broke in
 * practice: the exact flag names (duplicated in profile.ts because the packages install separately, with
 * no import between them) and the shell quoting of the ON_STOP chain, which holds `;`, `>` and `$` and
 * killed the pane instantly the first time it went out unquoted.
 */
import { describe, expect, test } from "vitest";
import { resolveCompletion } from "../src/completion/profile";
import { PANE_FLAGS, paneFlags } from "../src/core/pane";
import type { SubagentPaths } from "../src/core/paths";

const paths: SubagentPaths = {
	session: "s-aaaa",
	done: "s-aaaa-done",
	dir: "/tmp/pi-sub-s-aaaa",
	briefPath: "/tmp/pi-sub-s-aaaa/brief.md",
	artifactPath: "/tmp/pi-sub-s-aaaa/result.md",
	detailsPath: "/tmp/pi-sub-s-aaaa/details.md",
	exitFile: "/tmp/pi-sub-s-aaaa/exit",
	logPath: "/tmp/pi-sub-s-aaaa/log",
};

const valueAfter = (args: string[], flag: string): string | undefined => {
	const i = args.indexOf(`--${flag}`);
	return i < 0 ? undefined : args[i + 1];
};

describe("watchdog flag names", () => {
	test("the launcher emits the names pi-watchdog reads", () => {
		const args = resolveCompletion(true, paths).watchdogArgs;
		expect(args).toContain("--pi-kit-watchdog-config");
		expect(args).toContain("--pi-kit-watchdog-on-stop");
		expect(args).toContain("--pi-kit-watchdog-pidfile");
	});

	test("the pane-identity names are the ones gate.ts and the fence read", () => {
		expect([
			PANE_FLAGS.pane,
			PANE_FLAGS.watchdog,
			PANE_FLAGS.exitFile,
			PANE_FLAGS.done,
			PANE_FLAGS.debugLog,
			PANE_FLAGS.artifact,
			PANE_FLAGS.details,
			PANE_FLAGS.chunkChars,
			PANE_FLAGS.commitGuard,
			PANE_FLAGS.socket,
			PANE_FLAGS.verdictArtifact,
		]).toEqual([
			"pi-kit-pane",
			"pi-kit-watchdog",
			"pi-kit-exit",
			"pi-kit-done",
			"pi-kit-debug",
			"pi-kit-artifact",
			"pi-kit-details",
			"pi-kit-chunk-chars",
			"pi-kit-commit-guard",
			"pi-kit-socket",
			"pi-kit-verdict",
		]);
	});
});

describe("watchdog flag values", () => {
	test("the ON_STOP chain is ONE quoted shell word, not splittable", () => {
		const chain = valueAfter(resolveCompletion(true, paths).watchdogArgs, "pi-kit-watchdog-on-stop");
		expect(chain).toBeDefined();
		expect(chain?.startsWith("'") && chain?.endsWith("'")).toBe(true);
		expect(chain?.slice(1, -1)).not.toContain("'");
		expect(chain).toContain("wait-for -S s-aaaa-done");
		expect(chain).toContain("kill-session -t s-aaaa");
	});

	test("the config string stays one shell word", () => {
		const cfg = valueAfter(resolveCompletion(true, paths).watchdogArgs, "pi-kit-watchdog-config");
		expect(cfg).toBe("'timeout=5 max=50 mode=keep'");
	});

	test("the batch path passes no watchdog flags at all", () => {
		expect(resolveCompletion(false, paths).watchdogArgs).toEqual([]);
	});

	test("every pane disables commit-guard", () => {
		const args = paneFlags(paths, { watchdog: true });
		const i = args.indexOf(`--${PANE_FLAGS.commitGuard}`);
		expect(i).toBeGreaterThanOrEqual(0);
		expect(args[i + 1]).toBe("off");
	});

	test("no watchdog flag on the pane line when the batch profile runs", () => {
		expect(paneFlags(paths, { watchdog: false })).not.toContain(`--${PANE_FLAGS.watchdog}`);
		expect(paneFlags(paths, { watchdog: true })).toContain(`--${PANE_FLAGS.watchdog}`);
	});
});
