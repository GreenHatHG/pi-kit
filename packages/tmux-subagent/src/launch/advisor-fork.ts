/**
 * Advisor launch: the pane runs `pi --fork <main-session.jsonl>` so the advisor model reads the main
 * transcript verbatim and answers through submit_verdict (launch/verdict-extension.ts), whose handler
 * is the whole completion protocol. The pane gets --no-extensions plus only that extension and
 * bash-guard, so watchdog_decide and every other wrap-up channel cannot race it. Tools are
 * `submit_verdict,read,grep,bash`: the advisor may double-check the transcript against disk, but bash
 * is fenced read-only by bash-guard (`--pi-kit-bash-guard-mode=advisor`) and there is no edit/write.
 * Rounds are budgeted (--pi-kit-rounds, assistant messages); the wait happens inside the tool call.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isWatchdogAvailable } from "../completion/profile";
import { resolveAdvisorMaxRounds } from "../core/config";
import { PANE_FLAGS } from "../core/pane";
import { kebab, resolvePaths, type SubagentPaths, shortId } from "../core/paths";
import { runTmux, SOCKET, shQuote, styleSubagentSession } from "../core/tmux";
import { type AdvisorVerdict, MAX_NUDGES, parseVerdictArtifact } from "./verdict";

/** One budget, directly controlled: a hung judge is killed rather than salvaged. */
const ADVISOR_TIMEOUT_MS = 1800_000;

function buildConsultationPrompt(maxRounds: number): string {
	const budget =
		maxRounds > 0
			? `You have a budget of ${maxRounds} rounds (assistant messages); batch your tool calls within a round.`
			: "Round budget: unlimited (a 30-minute hard cap still applies).";
	return [
		"You are the advisor. The transcript above is the executor's session, verbatim, up to its last completed message;",
		"the executor just called the advisor tool because it hit a decision difficulty (its in-flight turn is not visible here).",
		"Review the whole transcript and answer with 400-700 tokens: conclusions first, grounded in the transcript",
		"(name files/functions/line numbers; mark anything unverified).",
		"You may use read/grep and read-only bash to double-check the transcript against disk; edit/write do not exist.",
		budget,
		`REQUIRED final action: call the submit_verdict tool with your verdict (PROCEED | REDIRECT | STOP) and judgment.`,
		`The judgment is delivered ONLY through that tool call; a text-only reply never reaches the executor.`,
		"You only judge - never start or continue the executor's work.",
	].join(" ");
}

interface AdvisorForkResult {
	ok: boolean;
	text: string;
	judgment?: string;
	verdict?: AdvisorVerdict;
}

async function waitForDone(pi: ExtensionAPI, paths: SubagentPaths): Promise<"done" | "timeout"> {
	const deadline = Date.now() + ADVISOR_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (existsSync(paths.exitFile)) return "done";
		const wait = pi.exec("sh", ["-c", `TMUX= tmux -L ${SOCKET} wait-for ${shQuote(paths.done)}`]);
		const timeout = new Promise<"timeout">((resolve) => {
			const t = setTimeout(() => resolve("timeout"), 60_000);
			t.unref?.();
		});
		const r = await Promise.race([wait.then(() => "signal" as const), timeout]);
		if (r === "signal" && existsSync(paths.exitFile)) return "done";
		// a killed wait-for client does not cancel the server-side wait: loop and spawn a fresh one,
		// while the exit-file check above bounds the whole wait to ADVISOR_TIMEOUT_MS
	}
	await runTmux(["kill-session", "-t", paths.session]);
	return "timeout";
}

export async function launchAdvisorFork(
	pi: ExtensionAPI,
	sessionFile: string,
	parentSessionId: string,
	advisorModel: string,
	verdictExtensionPath: string,
): Promise<AdvisorForkResult> {
	if (!existsSync(sessionFile)) {
		return { ok: false, text: `Advisor not started: main session file not found on disk (${sessionFile}).` };
	}
	if (!existsSync(verdictExtensionPath)) {
		return { ok: false, text: `Advisor not started: verdict extension not found (${verdictExtensionPath}).` };
	}
	if (!isWatchdogAvailable(pi)) {
		return {
			ok: false,
			text: "Advisor not started: the main session needs the watchdog extension for the advisor tool's wrap-up semantics. Load pi-watchdog and retry.",
		};
	}
	const paths = resolvePaths(`${kebab("advisor-fork")}-${shortId()}`);
	mkdirSync(paths.dir, { recursive: true });

	// --no-extensions keeps every installed extension (watchdog included) out, so submit_verdict is the
	// single wrap-up channel; bash-guard is loaded explicitly for the read-only fence only. stderr to a
	// file: a bad --model or a failed extension load exits at once and would otherwise be invisible. The
	// verdict handler pre-writes 0 (or 98 when the budget is spent) and that value is what the waiter
	// reads, because the SIGHUP from kill-session wins over the pane shell's `echo $?`.
	const maxRounds = resolveAdvisorMaxRounds();
	const piCommand = [
		"pi",
		"--no-extensions",
		"-e",
		shQuote(verdictExtensionPath),
		// the read-only fence lives in bash-guard, not in the verdict extension; the mode flag fails closed
		"-e",
		shQuote(fileURLToPath(import.meta.resolve("pi-kit-bash-guard/src/index.ts"))),
		"--pi-kit-bash-guard-mode",
		"advisor",
		// plain names replace the whole selection: judge with read/grep plus read-only bash, but no
		// edit/write - the advisor must never modify anything (the artifact is written by the handler)
		"--tools",
		"submit_verdict,read,grep,bash",
		"--fork",
		shQuote(sessionFile),
		"--model",
		shQuote(advisorModel),
		// the completion contract travels as CLI flags: env would reach every process this pane starts
		`--${PANE_FLAGS.exitFile}`,
		shQuote(paths.exitFile),
		`--${PANE_FLAGS.done}`,
		shQuote(paths.done),
		`--${PANE_FLAGS.socket}`,
		shQuote(SOCKET),
		// stands in for the write whitelist: the handler writes the artifact, the model never calls write
		`--${PANE_FLAGS.verdictArtifact}`,
		shQuote(paths.artifactPath),
		`--${PANE_FLAGS.rounds}`,
		String(maxRounds),
		`--${PANE_FLAGS.debugLog}`,
		shQuote(`${paths.dir}/signals.log`),
		shQuote(buildConsultationPrompt(maxRounds)),
		`2> ${shQuote(paths.logPath)}`,
	].join(" ");
	const paneCommand = `${piCommand}; echo $? > ${shQuote(paths.exitFile)}`;

	const launch = await runTmux(["new-session", "-d", "-s", paths.session, "-x", "220", "-y", "50", paneCommand]);
	if (launch.code !== 0) {
		return { ok: false, text: `Advisor launch failed: ${launch.stderr || launch.stdout}` };
	}
	await runTmux([
		"set-option",
		"-t",
		paths.session,
		"@pi-sub-parent-session",
		parentSessionId,
		";",
		"set-option",
		"-t",
		paths.session,
		"@pi-sub-mode",
		"advisor",
	]);
	await styleSubagentSession(paths.session);
	// Crash backstop: a pane that dies without any verdict handler action still fires the signal,
	// so the waiter sees a missing exit file (abnormal exit) instead of hanging.
	const hookError = await registerPaneDiedHook(paths);
	if (hookError) {
		await runTmux(["kill-session", "-t", paths.session]);
		return {
			ok: false,
			text: `Advisor not started: the pane-died hook failed to register (${hookError}), session reclaimed.`,
		};
	}

	// let the TUI settle, then submit the pre-filled prompt as the pane's first message
	await new Promise((r) => setTimeout(r, 3000));
	await runTmux(["send-keys", "-t", paths.session, "Enter"]);

	const outcome = await waitForDone(pi, paths);
	if (outcome === "timeout") {
		return {
			ok: false,
			text: `Advisor timed out after ${ADVISOR_TIMEOUT_MS / 1000}s and was killed. No verdict was submitted.`,
		};
	}
	const exit = existsSync(paths.exitFile) ? readFileSync(paths.exitFile, "utf8").trim() : "";
	if (exit !== "0" || !existsSync(paths.artifactPath)) {
		const tail = existsSync(paths.logPath) ? readFileSync(paths.logPath, "utf8").split("\n").slice(-10).join("\n") : "";
		return {
			ok: false,
			text:
				exit === "98"
					? `Advisor finished without submitting a verdict after ${MAX_NUDGES} guidance re-prompts. Last stderr lines:\n${tail || "(none)"}`
					: `Advisor run failed (exit ${exit || "missing"}). Last stderr lines:\n${tail || "(none)"}`,
		};
	}
	// line 1 is the VERDICT written by the handler from the structured argument, not from model prose
	const parsed = parseVerdictArtifact(readFileSync(paths.artifactPath, "utf8"));
	if (!parsed) {
		const raw = readFileSync(paths.artifactPath, "utf8").trim();
		return {
			ok: false,
			text: `Advisor submitted, but result.md does not start with a VERDICT line (PROCEED|REDIRECT|STOP) or the judgment body is empty. Raw content:\n${raw}`,
		};
	}
	const { verdict, judgment } = parsed;
	return { ok: true, text: judgment, judgment, verdict };
}

async function registerPaneDiedHook(paths: SubagentPaths): Promise<string | undefined> {
	const hook = await runTmux([
		"set-hook",
		"-t",
		paths.session,
		"pane-died",
		`run-shell -b 'TMUX= tmux -L ${SOCKET} wait-for -S ${paths.done}'`,
	]);
	if (hook.code === 0) return undefined;
	return (hook.stderr || hook.stdout).trim();
}
