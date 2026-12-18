/**
 * Wrap-up extension for the advisor fork pane, loaded with `pi -e <this file> --no-extensions` so the
 * watchdog is absent and submit_verdict is the ONLY wrap-up channel (bash-guard is also loaded, but
 * only fences bash). The handler validates, writes result.md, exits 0, signals, and closes the pane.
 * A turn that ends without a submission gets guidance while the round budget (assistant messages,
 * --pi-kit-rounds from the launcher) and the nudge budget last; then one forced-submit turn; a turn
 * that still ends without a verdict exits 98. There is no ON_STOP chain here — the pane command is
 * `pi ...; echo $? > exit` and the launcher's pane-died hook covers a crash.
 *
 * It talks to tmux and the exit file only through the pane CLI flags (src/core/pane.ts), so it needs
 * nothing from the launcher beyond the command line it was started with.
 */
import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { flagValue, PANE_FLAGS, registerPaneFlags } from "../core/pane";
import {
	type AdvisorVerdict,
	buildVerdictArtifact,
	DEFAULT_MAX_ROUNDS,
	MAX_NUDGES,
	parseRoundsFlag,
	VERDICT_CHOICES,
	wrapUpAction,
} from "./verdict";

const VERDICTS = VERDICT_CHOICES;

type Verdict = AdvisorVerdict;

const shQuote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

const TOOL_NAME = "submit_verdict";

const GUIDANCE = [
	`You MUST finish by calling the ${TOOL_NAME} tool, with:`,
	`- verdict: one of PROCEED | REDIRECT | STOP`,
	`- judgment: your full judgment text (400-700 tokens, conclusions first, grounded in the transcript;`,
	`  end the text with exactly one line "VERDICT: <choice>").`,
	"Do NOT call watchdog_decide or any other wrap-up tool - it does not exist. Do not just reply with text:",
	"a text-only reply never reaches the executor; only the tool call delivers your judgment.",
].join(" ");

// all four come from the launch line (launch/advisor-fork.ts)
const exitFile = flagValue(PANE_FLAGS.exitFile);
const doneChannel = flagValue(PANE_FLAGS.done);
const artifactPath = flagValue(PANE_FLAGS.verdictArtifact);
const socketName = flagValue(PANE_FLAGS.socket);

export default function (pi: ExtensionAPI) {
	// pi rejects an unregistered --flag, so declare the whole pane contract even though this pane reads
	// only four of them
	registerPaneFlags(pi);
	if (!exitFile || !doneChannel || !artifactPath || !socketName) return; // not an advisor pane; stay inert

	let submitted = false;
	let nudges = 0;
	let forcedSent = false;
	let rounds = 0;
	const maxRounds = parseRoundsFlag(flagValue(PANE_FLAGS.rounds));

	const signalDone = () => {
		pi.exec("sh", ["-c", `TMUX= tmux -L ${shQuote(socketName)} wait-for -S ${shQuote(doneChannel)}`]).catch(() => {});
	};

	// kill-session takes a session name, not a pane, so $TMUX_PANE does not work here; the done channel
	// carries it: <session>-done -> <session>
	const sessionName = doneChannel.replace(/-done$/, "");
	const killSession = () => {
		setTimeout(() => {
			pi.exec("sh", [
				"-c",
				`TMUX= tmux -L ${shQuote(socketName)} kill-session -t ${shQuote(sessionName)} 2>/dev/null || true`,
			]).catch(() => {});
		}, 300);
	};

	const wrapUp = (verdict: Verdict, judgment: string) => {
		submitted = true;
		// the launcher parses this file, not the model's prose, so the structured argument is the source
		// of truth and the body need not repeat the verdict line
		writeFileSync(artifactPath, buildVerdictArtifact(verdict, judgment));
		writeFileSync(exitFile, "0");
		signalDone();
		killSession();
	};

	pi.registerTool({
		name: TOOL_NAME,
		label: "Submit verdict",
		description: [
			"REQUIRED final action: submit your judgment and end the consultation.",
			"verdict: PROCEED (plan is sound, keep going) | REDIRECT (wrong path - say what to do instead, in order) | STOP (halt and escalate to the user, say why).",
			"judgment: 400-700 tokens, conclusions first, grounded in the transcript (name files/functions/line numbers; mark anything unverified), ending with exactly one line 'VERDICT: <choice>'.",
			"Call it once, at the end. You only judge - never start or continue the executor's work. Before calling it you may use read/grep and read-only bash to double-check; edit/write do not exist.",
		].join(" "),
		parameters: Type.Object({
			verdict: Type.Union(
				VERDICTS.map((v) => Type.Literal(v)),
				{
					description: "One of PROCEED | REDIRECT | STOP",
				},
			),
			judgment: Type.String({ description: "The full judgment text, ending with a 'VERDICT: <choice>' line" }),
		}),
		async execute(_id: string, params: { verdict: Verdict; judgment: string }) {
			const judgment = params.judgment?.trim() ?? "";
			if (judgment.length < 50) {
				return {
					content: [{ type: "text", text: `Rejected: judgment is empty or too short. ${GUIDANCE}` }],
					details: {},
					isError: true,
				};
			}
			wrapUp(params.verdict, judgment);
			return {
				content: [{ type: "text", text: "Verdict accepted. The consultation is closed; the pane is closing." }],
				details: {},
			};
		},
	});

	// A round is one assistant message: a turn that batches several tool calls still counts once.
	pi.on("message_update", (event) => {
		const ev = (event as { assistantMessageEvent?: { type?: string } }).assistantMessageEvent;
		if (ev?.type === "start") rounds++;
	});

	pi.on("agent_end", async () => {
		if (submitted) return;
		const action = wrapUpAction(rounds, maxRounds, nudges, forcedSent);
		if (action === "exit98") {
			// 98 = wrapped up without a deliverable; the waiter reads it when the pane dies
			writeFileSync(exitFile, "98");
			signalDone();
			killSession();
			return;
		}
		if (action === "force") {
			forcedSent = true;
			pi.sendUserMessage(
				`Your round budget is spent. Run NO more tools. Call ${TOOL_NAME} NOW with the best judgment you can give from what you already have. ${GUIDANCE}`,
			);
			return;
		}
		nudges++;
		pi.sendUserMessage(
			`Your turn ended without calling ${TOOL_NAME}, so your judgment was never delivered. ${GUIDANCE}`,
		);
	});
}
