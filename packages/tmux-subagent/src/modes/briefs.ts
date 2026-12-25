/** Brief templates for the remaining modes. */
import { WATCHDOG_TOOL } from "../completion/profile";
import { type DeliverableWriteOptions, resolveDeliverableWriteLimit } from "../core/config";

function buildCompletionSection(useWatchdog: boolean): string {
	if (!useWatchdog) return "";
	return `
## Wrap up
- When everything is done, call ${WATCHDOG_TOOL} with decision "done" as your last action
- If a watchdog check reaches you before you are done, call ${WATCHDOG_TOOL} with decision "continue"
`;
}

function buildWriteSection(writeOptions: DeliverableWriteOptions | undefined, target = "core"): string {
	const limit = resolveDeliverableWriteLimit(writeOptions);
	return limit === undefined
		? `- Write the complete ${target} report in one deliverable_append call. Use edit only to fix already-written text`
		: `- Build the ${target} report with deliverable_append, one section per call, each chunk at most ${limit} characters. Use edit only to fix already-written text`;
}

export function buildTaskBrief(
	question: string,
	context: string | undefined,
	artifactPath: string,
	useWatchdog: boolean,
	_userWords?: string,
	writeOptions?: DeliverableWriteOptions,
): string {
	return `# Task brief

## Goal
${question}

## Known context
${context?.trim() || "(none)"}

## Deliverable
- Write the deliverable to ${artifactPath}
${buildWriteSection(writeOptions)}
${buildCompletionSection(useWatchdog)}
## Boundaries
- Do not delegate or modify project files. Use only temporary files for probes.`;
}

export function buildVerificationBrief(
	question: string,
	context: string | undefined,
	artifactPath: string,
	useWatchdog: boolean,
	userWords?: string,
	writeOptions?: DeliverableWriteOptions,
): string {
	const detailsPath = artifactPath.replace(/\/result\.md$/, "/details.md");
	const tools = useWatchdog
		? `read/bash/edit/deliverable_append/${WATCHDOG_TOOL}`
		: "read/bash/edit/deliverable_append";
	return `# Verification brief

## Original task
${question}

## User's own words (verbatim from the session log; overrides the implementer's narrative)
${userWords?.trim() || "(none collected — the original task section above is your only source for the user's intent)"}

## Implementer's claim
${context?.trim() || "(none given — inspect the repo)"}

## Scope (settle it before you start)
- In scope: the original task and regressions in touched code.
- Out of scope: pre-existing defects and unrelated hardening. Put these under Warnings.

## Verification
- PASS = the original task is met.
- PARTIAL = the task is met with an explicit limitation.
- FAIL = the task is not met or the change introduced a regression.
- PARTIAL is NOT a soft FAIL.
- Put out-of-scope findings under ## Observations (non-blocking); they must NOT move the verdict.

## Deliverable
- Write details.md first at ${detailsPath}, organized by check.
- Then write result.md at ${artifactPath} with exactly: # Verification Report, ## Summary, ## Core findings, ## Failed points, ## Warnings, ## Required action, ## Details.
- Use None for empty sections. Keep no more than five items in each list; put extra content in details.md.
- Link details with [Full verification details](details.md).
- Each failed point must include the check, expected result, actual result, and location when known.
- Use deliverable_append target "details" for details.md, then target "core" for result.md. Both files must be non-empty.
${buildWriteSection(writeOptions, "details")}
${buildWriteSection(writeOptions, "core")}
- End result.md with exactly one line: VERDICT: PASS, VERDICT: FAIL, or VERDICT: PARTIAL.
${buildCompletionSection(useWatchdog)}
## Boundaries
- Your tools are only ${tools}.
- Never modify project files, install dependencies, or run git write operations.`;
}

export function buildWebResearchBrief(
	question: string,
	context: string | undefined,
	artifactPath: string,
	useWatchdog: boolean,
	_userWords?: string,
	writeOptions?: DeliverableWriteOptions,
): string {
	return `# Web research brief

## Question
${question}

## Known context
${context?.trim() || "(none)"}

## Deliverable
- Write conclusions with source URLs to ${artifactPath}
${buildWriteSection(writeOptions)}
${buildCompletionSection(useWatchdog)}
## Boundaries
- Use web tools for web search and page fetch. Do not modify the project.`;
}
