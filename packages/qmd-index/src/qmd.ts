import { spawn } from "node:child_process";

export const UPDATE_TIMEOUT_MS = 300_000;
export const EMBED_TIMEOUT_MS = 180_000;

// How to invoke qmd. Override with QMD_INDEX_COMMAND (whitespace-split argv),
// e.g. "enclave unboxexec -- qmd" inside SRT sandboxes. Auto-detects otherwise.
export function qmdCommand(): string[] {
	if (process.env.QMD_INDEX_COMMAND) {
		return process.env.QMD_INDEX_COMMAND.trim().split(/\s+/);
	}
	return process.env.ENCLAVE_SANDBOX === "1" ? ["enclave", "unboxexec", "--", "qmd"] : ["qmd"];
}

export function runQmd(
	args: string[],
	timeoutMs: number,
	prefix: string[] = qmdCommand(),
): Promise<{ ok: boolean; output: string }> {
	return new Promise((resolve) => {
		const argv = [...prefix, ...args];
		const cmd = argv[0];
		if (cmd === undefined) {
			resolve({ ok: false, output: "empty command" });
			return;
		}
		const child = spawn(cmd, argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		let done = false;
		child.stdout.on("data", (d: Buffer) => {
			output += d.toString();
		});
		child.stderr.on("data", (d: Buffer) => {
			output += d.toString();
		});

		const timer = setTimeout(() => {
			if (done) return;
			done = true;
			child.kill("SIGKILL");
			resolve({ ok: false, output: `${output}\n[timeout]` });
		}, timeoutMs);

		child.on("error", (err) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve({ ok: false, output: String(err) });
		});
		child.on("close", (code) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve({ ok: code === 0, output });
		});
	});
}
