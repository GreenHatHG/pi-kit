import { buildTaskBrief, buildVerificationBrief, buildWebResearchBrief } from "./briefs";
import { verificationPresetFlags, webResearchPresetFlags } from "./presets";

export interface SubagentDisplay {
	briefLabel: string;
	replyLabel: string;
}

export type ModeName = "task" | "web-research" | "verification";

export interface SubagentMode {
	name: ModeName;
	/** Verification reports have a short core file plus a details file. */
	requiresDetails?: boolean;
	/** userWords = verbatim user text from the session log; only the verification brief uses it. */
	brief(
		question: string,
		context: string | undefined,
		artifactPath: string,
		useWatchdog: boolean,
		userWords?: string,
	): string;
	/** Put first in the launch args: pi's single-value flags are last-wins, so the caller can override. */
	presetFlags(useWatchdog: boolean): string[];
	display: SubagentDisplay;
}

export const taskMode: SubagentMode = {
	name: "task",
	brief: (question, context, artifactPath, useWatchdog, _userWords) =>
		buildTaskBrief(question, context, artifactPath, useWatchdog, _userWords),
	presetFlags: () => ["--exclude-tools", "write"],
	display: { briefLabel: "Sub-agent brief", replyLabel: "Sub-agent reply" },
};

export const verificationMode: SubagentMode = {
	name: "verification",
	requiresDetails: true,
	brief: (question, context, artifactPath, useWatchdog, userWords) =>
		buildVerificationBrief(question, context, artifactPath, useWatchdog, userWords),
	presetFlags: verificationPresetFlags,
	display: { briefLabel: "Verification brief", replyLabel: "Verification reply" },
};

export const webResearchMode: SubagentMode = {
	name: "web-research",
	brief: (question, context, artifactPath, useWatchdog, _userWords) =>
		buildWebResearchBrief(question, context, artifactPath, useWatchdog, _userWords),
	presetFlags: () => webResearchPresetFlags(),
	display: { briefLabel: "Web research brief", replyLabel: "Web research reply" },
};
