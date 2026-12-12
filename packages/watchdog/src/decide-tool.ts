export { markProactiveStop, recordProactiveStop } from "./policy.ts";

import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	BAD_DECISION_NOTE,
	DECISION_CONTINUE,
	DECISION_DONE,
	DECISION_NOTE_MAX_CHARS,
	DECISION_WAIT_USER,
	DECISIONS,
	type Decision,
	NOT_IN_CHECK_TURN_NOTE,
	TOOL_DESCRIPTION,
	TOOL_NAME,
	TOOL_PROMPT_GUIDELINES,
	TOOL_PROMPT_SNIPPET,
	UNDELIVERED_STOP_NOTE,
} from "./constants.ts";
import { stopWatchdog } from "./policy.ts";
import { turnCarriesText } from "./run-scan.ts";
import { getDecisionWindow, getPi, isRunning, isSilentStopWarned, isSuspended, setSilentStopWarned } from "./state.ts";

export function registerDecideTool() {
	getPi().registerTool({
		name: TOOL_NAME,
		label: "Watchdog decide",
		description: TOOL_DESCRIPTION,
		promptSnippet: TOOL_PROMPT_SNIPPET,
		promptGuidelines: TOOL_PROMPT_GUIDELINES,
		parameters: Type.Object({
			decision: Type.Union([
				Type.Literal(DECISION_CONTINUE),
				Type.Literal(DECISION_DONE),
				Type.Literal(DECISION_WAIT_USER),
			]),
			note: Type.Optional(
				Type.String({
					description:
						"One short line for the user (under ~100 characters). It shows in the watchdog card; never a report or a deliverable — " +
						"it is not where your conclusion goes, that belongs in a normal text message.",
				}),
			),
		}),
		// A zero-line Text with renderShell "self" keeps the call/result lines blank; returning null
		// crashes pi's TUI (MouseRegion.render → null.render).
		renderShell: "self",
		renderCall: () => new Text("", 0, 0),
		renderResult: () => new Text("", 0, 0),
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const decision = params?.decision as Decision | undefined;
			const note = typeof params?.note === "string" ? params.note.slice(0, DECISION_NOTE_MAX_CHARS) : undefined;
			if (!isRunning()) {
				return {
					content: [
						{
							type: "text",
							text: isSuspended()
								? "Already suspended. Nothing to do — end your turn normally."
								: "Watchdog is not running. Nothing to stop — end your turn normally.",
						},
					],
					details: {},
				};
			}
			// Guarded, not trusted: a payload that slipped past validation must not read as "no answer"
			// in a turn where every other tool is blocked.
			const decisionWindow = getDecisionWindow();
			if (decisionWindow !== null) {
				const window = decisionWindow; // shadows the DOM-ish global; the answered window, even if a later send clears it
				if (decision === undefined || !DECISIONS.includes(decision)) {
					// Throw, not return isError: pi only marks a result as an error when execute() throws, and the
					// model has to see this as a failure it can fix inside the same check turn.
					throw new Error(
						BAD_DECISION_NOTE +
							(decision === undefined ? "" : ` Got ${JSON.stringify(decision)}.`) +
							" This check is not answered yet — call again with a valid decision.",
					);
				}
				window.decision = decision;
				window.note = note;
				if (decision === DECISION_CONTINUE) {
					return { content: [{ type: "text", text: "Continuing in the next turn." }], details: {}, terminate: true };
				}
				return stopWatchdog(toolCallId, decision, note, ctx);
			}
			if (decision === DECISION_CONTINUE) {
				throw new Error(NOT_IN_CHECK_TURN_NOTE);
			}
			if (decision !== DECISION_DONE && decision !== DECISION_WAIT_USER) {
				throw new Error(
					`${BAD_DECISION_NOTE} Here, outside a check, only "${DECISION_DONE}" and "${DECISION_WAIT_USER}" do anything.`,
				);
			}
			if (!isSilentStopWarned() && !turnCarriesText(toolCallId, ctx)) {
				setSilentStopWarned(true);
				throw new Error(UNDELIVERED_STOP_NOTE);
			}
			return stopWatchdog(toolCallId, decision, note, ctx);
		},
	});
}
