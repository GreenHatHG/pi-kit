import { afterEach, expect, test } from "vitest";
import { qmdCommand, runQmd } from "../src/qmd";

const saved = { ...process.env };

afterEach(() => {
	process.env = { ...saved };
});

test("QMD_INDEX_COMMAND override wins and whitespace-splits", () => {
	process.env.QMD_INDEX_COMMAND = "enclave unboxexec -- qmd";
	expect(qmdCommand()).toEqual(["enclave", "unboxexec", "--", "qmd"]);
});

test("sandbox default goes through the unboxexec hop", () => {
	delete process.env.QMD_INDEX_COMMAND;
	process.env.ENCLAVE_SANDBOX = "1";
	expect(qmdCommand()).toEqual(["enclave", "unboxexec", "--", "qmd"]);
});

test("plain default outside the sandbox", () => {
	delete process.env.QMD_INDEX_COMMAND;
	delete process.env.ENCLAVE_SANDBOX;
	expect(qmdCommand()).toEqual(["qmd"]);
});

test("runQmd resolves ok with collected output on exit 0", async () => {
	const res = await runQmd(["update"], 10_000, [
		process.execPath,
		"-e",
		'console.log("Indexed: 1 new, 0 updated, 0 unchanged, 0 removed")',
	]);
	expect(res.ok).toBe(true);
	expect(res.output).toContain("Indexed: 1 new");
});

test("runQmd resolves not-ok on non-zero exit and keeps stderr", async () => {
	const res = await runQmd(["update"], 10_000, [
		process.execPath,
		"-e",
		'process.stderr.write("boom"); process.exit(1)',
	]);
	expect(res.ok).toBe(false);
	expect(res.output).toContain("boom");
});

test("runQmd resolves not-ok with spawn error for a missing binary", async () => {
	const res = await runQmd(["update"], 10_000, ["definitely-not-a-real-binary-xyz"]);
	expect(res.ok).toBe(false);
	expect(res.output).toContain("Error");
});

test("runQmd kills a hanging child at the timeout", async () => {
	const res = await runQmd(["hang"], 150, [process.execPath, "-e", "setInterval(() => {}, 1000)"]);
	expect(res.ok).toBe(false);
	expect(res.output).toContain("[timeout]");
});
