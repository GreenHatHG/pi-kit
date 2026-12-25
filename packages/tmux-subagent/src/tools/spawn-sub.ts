import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { taskMode } from "../modes/types";
import { showSubagentBrief, watchSubagentReply } from "../ui/subagent-entries";
import { type LaunchFn, renderResultWithOps, startedToolResult } from "./shared";

export function setupSpawnSub(pi: ExtensionAPI, launch: LaunchFn): void {
	pi.registerTool({
		name: "spawn_sub",
		label: "Sub-agent delegation",
		description: [
			"Delegate a task to an isolated pi sub-agent; the full deliverable is written to a system-generated path",
			"(/tmp/pi-sub-<session>/result.md), whose exact value is given in the tool response.",
			"Do not put the deliverable path in `question` — the brief the sub-agent receives already carries it",
		].join(" "),
		promptSnippet: "delegate multi-step or context-heavy tasks to an isolated tmux sub-agent",
		// only pre-call decision info belongs here: how to collect the result depends on runtime values,
		// so it ships in the tool result instead
		promptGuidelines: [
			"spawn_sub: use for multi-step, exploration-heavy, or token-heavy tasks; keep single-step work in the main session.",
			"spawn_sub: distill everything the sub-agent needs into the context parameter before calling — file paths, conclusions so far, URLs, constraints.",
		],
		parameters: Type.Object({
			question: Type.String({
				description:
					"Task goal, stated precisely; define what a good deliverable looks like (depth, language, acceptance criteria)",
			}),
			context: Type.Optional(
				Type.String({
					description:
						"Session context relevant to the task: file paths, conclusions so far, URLs, user preferences or constraints. The sub-agent has zero memory of this conversation — anything not written here is unknown to it",
				}),
			),
			max_char: Type.Optional(
				Type.Integer({ minimum: 1, description: "Maximum characters per deliverable_append call." }),
			),
			write_mode: Type.Optional(
				Type.Union([Type.Literal("single"), Type.Literal("chunked")], {
					description: "Use one append by default; choose chunked to write in batches.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const options = {
				...(params.max_char === undefined ? {} : { maxChar: params.max_char }),
				...(params.write_mode === undefined ? {} : { writeMode: params.write_mode }),
			};
			const r = await launch(
				params.question,
				params.context,
				undefined,
				ctx.sessionManager.getSessionId(),
				undefined,
				options,
			);
			if (r.ok) {
				// brief/reply are appendEntry only: display, not LLM context
				showSubagentBrief(pi, r, taskMode.display);
				watchSubagentReply(pi, r, taskMode.display);
			}
			return startedToolResult(r.text, r.ops);
		},
		renderResult(result, _options, theme, _context) {
			return renderResultWithOps(result, "Started. Common commands (copy into any terminal):", theme);
		},
	});
}
