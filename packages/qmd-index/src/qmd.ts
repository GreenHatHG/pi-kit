import { spawn } from "node:child_process";
import { piKitSection } from "pi-kit-config";

export const UPDATE_TIMEOUT_MS = 300_000;
export const EMBED_TIMEOUT_MS = 180_000;

// How to invoke qmd. Durable override: settings.json piKit.qmdindex.command (argv array), set by
// the extension factory; the ENCLAVE_SANDBOX auto-detect stays (external env, not ours).
export function qmdCommand(kitCommand?: string[]): string[] {
	if (kitCommand !== undefined && kitCommand.length > 0) return kitCommand;
	return process.env.ENCLAVE_SANDBOX === "1" ? ["enclave", "unboxexec", "--", "qmd"] : ["qmd"];
}

/** piKit.qmdindex.command -> argv override; undefined when absent or malformed. */
export function kitCommand(): string[] | undefined {
	const section = piKitSection("qmdindex");
	const command = section?.command;
	return Array.isArray(command) && command.length > 0 && command.every((c) => typeof c === "string")
		? (command as string[])
		: undefined;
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
		child.on("close", (code, signal) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve({
				ok: code === 0,
				output: `${output}${output.endsWith("\n") ? "" : "\n"}[exit code: ${code ?? "unknown"}${signal ? `, signal: ${signal}` : ""}]`,
			});
		});
	});
}
