import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { webResearchMode } from "../modes/types";
import { showSubagentBrief, watchSubagentReply } from "../ui/subagent-entries";
import { type LaunchFn, renderResultWithOps, startedToolResult } from "./shared";

export function setupWebResearch(pi: ExtensionAPI, launch: LaunchFn): void {
	pi.registerTool({
		name: "web_research",
		label: "Web research",
		description: [
			"Delegate a web-research task to an isolated pi sub-agent in tmux. The sub-agent runs the web searches and",
			"page fetches itself; only distilled conclusions with source URLs enter this conversation. The full deliverable is",
			"written to a system-generated path (/tmp/pi-sub-<session>/result.md), whose exact value is given in the tool response.",
			"Do not put the deliverable path in `question` — the brief the sub-agent receives already carries it",
		].join(" "),
		promptSnippet: "delegate web search/fetch to an isolated tmux sub-agent; only distilled conclusions return",
		// the main session has no web tools by design, so this line has to be blunt or raw page text leaks in
		promptGuidelines: [
			"web_research: ALL web search and page fetch goes through this tool — the main session has no direct web access by design; raw search results and page content must never enter this conversation.",
			"web_research: distill everything the sub-agent needs into the context parameter — the precise question, known URLs, facts so far, constraints (language, recency, depth).",
			"web_research: not for local questions answerable from files in this repo — keep those in the main session.",
		],
		parameters: Type.Object({
			question: Type.String({
				description:
					"The research question, stated precisely: what a good answer looks like (depth, language, recency, acceptance criteria)",
			}),
			context: Type.Optional(
				Type.String({
					description: [
						"Self-contained context the sub-agent needs: URLs, conclusions so far, user preferences or constraints.",
						"It has zero memory of this conversation — anything not written here is unknown to it",
					].join(" "),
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
				showSubagentBrief(pi, r, webResearchMode.display);
				watchSubagentReply(pi, r, webResearchMode.display);
			}
			return startedToolResult(r.text, r.ops);
		},
		renderResult(result, _options, theme, _context) {
			return renderResultWithOps(result, "Web-research sub-agent started (copy into any terminal to watch):", theme);
		},
	});
}
