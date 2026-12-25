import { Text } from "@earendil-works/pi-tui";
import type { DeliverableWriteOptions } from "../core/config";

export type LaunchFn = (
	question: string,
	context: string | undefined,
	sessionFile?: string,
	parentSessionId?: string,
	/** verbatim user text; the verification brief adds it as ground truth */
	userWords?: string,
	/** request-level max_char / write_mode */
	writeOptions?: DeliverableWriteOptions,
) => Promise<{
	ok: boolean;
	text: string;
	ops?: string;
	brief?: string;
	artifactPath?: string;
	exitFile?: string;
	session?: string;
	done?: string;
	logPath?: string;
}>;

/** text goes into the LLM context; ops only into details, so the cheatsheet stays out of it. */
export function startedToolResult(text: string, ops?: string) {
	return {
		content: [{ type: "text" as const, text }],
		details: { ops },
	};
}

export function renderResultWithOps(
	result: { content: ReadonlyArray<{ type: string; text?: string }>; details?: unknown },
	startedPrefix: string,
	theme: { fg(key: string, text: string): string },
) {
	const ops = (result.details as { ops?: string } | undefined)?.ops;
	if (!ops) {
		const first = result.content[0];
		return new Text(first?.type === "text" ? (first.text ?? "") : "", 0, 0);
	}
	return new Text(theme.fg("muted", `${startedPrefix}\n${ops}`), 0, 0);
}
