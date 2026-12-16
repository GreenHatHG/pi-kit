import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { acquireLock, releaseLock } from "../src/lock";

const dir = mkdtempSync(join(tmpdir(), "qmd-lock-"));
const lockPath = join(dir, "test.lock");

afterEach(() => {
	releaseLock(lockPath);
});

test("first acquire wins, second fails", () => {
	expect(acquireLock(lockPath)).toBe(true);
	expect(acquireLock(lockPath)).toBe(false);
});

test("release lets the next acquire win", () => {
	expect(acquireLock(lockPath)).toBe(true);
	releaseLock(lockPath);
	expect(acquireLock(lockPath)).toBe(true);
});

test("stale lock is broken automatically", () => {
	writeFileSync(lockPath, "999999");
	const stale = new Date(Date.now() - 11 * 60_000);
	utimesSync(lockPath, stale, stale);
	expect(acquireLock(lockPath)).toBe(true);
});

test("release on a missing lock does not throw", () => {
	expect(() => releaseLock(join(dir, "never-created.lock"))).not.toThrow();
});

test("cleanup removes temp dir", () => {
	rmSync(dir, { recursive: true, force: true });
});
