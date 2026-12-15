import { buildTaskBrief, buildVerificationBrief, buildWebResearchBrief } from "./briefs";
import { verificationPresetFlags, webResearchPresetFlags } from "./presets";

export interface SubagentDisplay {
	briefLabel: string;
	replyLabel: string;
}

export type ModeName = "task" | "web-research" | "verification";

export interface SubagentMode {
	name: ModeName;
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
	brief: buildTaskBrief,
	presetFlags: () => ["--exclude-tools", "write"],
	display: { briefLabel: "Sub-agent brief", replyLabel: "Sub-agent reply" },
};

export const verificationMode: SubagentMode = {
	name: "verification",
	brief: buildVerificationBrief,
	presetFlags: verificationPresetFlags,
	display: { briefLabel: "Verification brief", replyLabel: "Verification reply" },
};

export const webResearchMode: SubagentMode = {
	name: "web-research",
	brief: buildWebResearchBrief,
	presetFlags: () => webResearchPresetFlags(),
	display: { briefLabel: "Web research brief", replyLabel: "Web research reply" },
};
