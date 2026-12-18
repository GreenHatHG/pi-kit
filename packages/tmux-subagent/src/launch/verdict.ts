/** Verdict contract shared by the advisor fork launcher (src/launch/advisor-fork.ts) and the verdict extension (src/launch/verdict-extension.ts). */

export type AdvisorVerdict = "PROCEED" | "REDIRECT" | "STOP";

export const VERDICT_CHOICES = ["PROCEED", "REDIRECT", "STOP"] as const;

/** Advisor round budget when piKit.tmuxsubagent.advisorMaxRounds is unset; 0 = unlimited. */
export const DEFAULT_MAX_ROUNDS = 4;

/** Guidance re-prompts after a turn that ended without a submit_verdict call (the unlimited-rounds backstop). */
export const MAX_NUDGES = 3;

/** What the wrap-up extension does when a turn ends without a submitted verdict. */
export type WrapUpAction = "nudge" | "force" | "exit98";

/**
 * One budget, two exhaust paths. `rounds` counts assistant messages (a batched tool-call round is
 * ONE round). When the round budget (maxRounds > 0) or the nudge budget runs out, the advisor gets
 * exactly one forced-submit turn; a turn that still ends without a verdict exits 98.
 */
export function wrapUpAction(rounds: number, maxRounds: number, nudges: number, forcedSent: boolean): WrapUpAction {
	if (forcedSent) return "exit98";
	if ((maxRounds > 0 && rounds >= maxRounds) || nudges >= MAX_NUDGES) return "force";
	return "nudge";
}

/** Parse the --pi-kit-rounds value; missing/invalid falls back to DEFAULT_MAX_ROUNDS. */
export function parseRoundsFlag(raw: string | undefined): number {
	const n = Number(raw?.trim());
	return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX_ROUNDS;
}

/** Line 1 of result.md, written by the submit_verdict handler from the structured tool argument. */
export function buildVerdictArtifact(verdict: AdvisorVerdict, judgment: string): string {
	return `VERDICT: ${verdict}\n\n${judgment}`;
}

/** Parse the launcher-side result.md; returns undefined when line 1 is not a valid verdict line. */
export function parseVerdictArtifact(raw: string): { verdict: AdvisorVerdict; judgment: string } | undefined {
	const m = raw.trim().match(/^VERDICT:\s*(PROCEED|REDIRECT|STOP)\s*\n([\s\S]+)$/);
	const verdict = m?.[1];
	const body = m?.[2];
	if (!verdict || !body) return undefined;
	const judgment = body.trim();
	if (!judgment) return undefined;
	return { verdict: verdict.toUpperCase() as AdvisorVerdict, judgment };
}
