/**
 * The pane contract: what the launcher hands to a sub-agent pi, and how that pi reads it back.
 *
 * It travels as CLI flags, never as env vars. pi copies `process.env` into every child, so an env
 * contract also reaches processes the pane starts through bash — and a nested pi then believes it IS
 * the pane: `session/gate.ts` would write 97 into the parent run's exit file and release the parent's
 * waiter, and the write fence would point at the parent's deliverable. argv belongs to one process.
 *
 * pi applies CLI flag values AFTER extensions load, so `pi.getFlag()` returns only the default inside
 * the factory — and the factory is where the pane branch must be decided (tools must never be
 * registered there). So this module parses process.argv itself. `registerPaneFlags` still declares
 * every flag, so pi rejects a typo or a flag from an uninstalled extension and documents them.
 */

import { dirname, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type DeliverableWriteOptions, resolveDeliverableWriteLimit } from "./config";
import type { SubagentPaths } from "./paths";

/** Every name starts with `pi-kit-`, so it cannot collide with a pi flag or another extension's flag. */
export const PANE_FLAGS = {
	pane: "pi-kit-pane",
	watchdog: "pi-kit-watchdog",
	exitFile: "pi-kit-exit",
	done: "pi-kit-done",
	debugLog: "pi-kit-debug",
	artifact: "pi-kit-artifact",
	details: "pi-kit-details",
	chunkChars: "pi-kit-chunk-chars",
	commitGuard: "pi-kit-commit-guard",
	socket: "pi-kit-socket",
	verdictArtifact: "pi-kit-verdict",
	rounds: "pi-kit-rounds",
} as const;

/** `pi-kit-socket` and `pi-kit-verdict` belong to the advisor pane (launch/verdict-extension.ts). */
const DESCRIPTIONS: Array<[string, "boolean" | "string", string]> = [
	[PANE_FLAGS.pane, "boolean", "Run as a tmux-subagent pane (no delegation tools, no main-session wiring)."],
	[PANE_FLAGS.watchdog, "boolean", "This pane was launched with the watchdog wrap-up profile."],
	[PANE_FLAGS.exitFile, "string", "Path where this pane records its exit code."],
	[PANE_FLAGS.done, "string", "tmux wait-for channel this pane signals when it wraps up."],
	[PANE_FLAGS.debugLog, "string", "Flight-recorder log path for this pane."],
	[PANE_FLAGS.artifact, "string", "Deliverable path; write/edit is fenced to it."],
	[PANE_FLAGS.details, "boolean", "Verification panes must write a non-empty details.md beside result.md."],
	[PANE_FLAGS.chunkChars, "string", "Maximum characters per write payload in this pane."],
	[PANE_FLAGS.socket, "string", "tmux socket name this pane signals on."],
	[PANE_FLAGS.verdictArtifact, "string", "Advisor verdict artifact path."],
	[PANE_FLAGS.rounds, "string", "Advisor round budget (assistant messages); 0 = unlimited."],
];

export function registerPaneFlags(pi: ExtensionAPI): void {
	for (const [name, type, description] of DESCRIPTIONS) {
		pi.registerFlag(name, { type, description });
	}
}

/** Accepts `--name value` and `--name=value`, like pi's own parser. */
export function flagValue(name: string): string | undefined {
	const argv = process.argv.slice(2);
	const inline = argv.find((arg) => arg.startsWith(`--${name}=`));
	if (inline) return inline.slice(name.length + 3) || undefined;
	const i = argv.indexOf(`--${name}`);
	if (i < 0) return undefined;
	const next = argv[i + 1];
	if (next === undefined || next.startsWith("-")) return undefined;
	return next;
}

function hasFlag(name: string): boolean {
	return process.argv.slice(2).some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
}

export const DEFAULT_CHUNK_CHARS = 4000;

function resolveChunkChars(chunkChars?: number | null): string | undefined {
	if (chunkChars === null) return undefined;
	const value = chunkChars ?? resolveDeliverableWriteLimit();
	return value === undefined ? undefined : String(value);
}

/** Parsed once at factory time: the launch line never changes while the process lives. */
export interface ProcessRole {
	kind: "main" | "sub";
	watchdog: boolean;
	exitFile?: string | undefined;
	done?: string | undefined;
	debugLog?: string | undefined;
	artifact?: string | undefined;
	detailsRequired: boolean;
	socket?: string | undefined;
	verdictArtifact?: string | undefined;
}

export function resolveProcessRole(): ProcessRole {
	const pane = hasFlag(PANE_FLAGS.pane);
	return {
		kind: pane ? "sub" : "main",
		watchdog: pane && hasFlag(PANE_FLAGS.watchdog),
		exitFile: flagValue(PANE_FLAGS.exitFile),
		done: flagValue(PANE_FLAGS.done),
		debugLog: flagValue(PANE_FLAGS.debugLog),
		artifact: pane ? flagValue(PANE_FLAGS.artifact) : undefined,
		detailsRequired: pane && hasFlag(PANE_FLAGS.details),
		socket: flagValue(PANE_FLAGS.socket),
		verdictArtifact: flagValue(PANE_FLAGS.verdictArtifact),
	};
}

/** The payload cap this pane enforces; undefined = gate off (unset or not a positive integer). */
export function paneChunkChars(): number | undefined {
	const raw = flagValue(PANE_FLAGS.chunkChars)?.trim();
	if (!raw) return undefined;
	const n = Number(raw);
	return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Absolute whitelisted deliverable path; undefined when this process is not a fenced pane. */
export function paneArtifact(): string | undefined {
	const p = resolveProcessRole().artifact?.trim();
	return p ? resolve(p) : undefined;
}

export function paneDetailsArtifact(): string | undefined {
	if (!resolveProcessRole().detailsRequired) return undefined;
	const p = paneArtifact();
	return p ? `${dirname(p)}/details.md` : undefined;
}

/** pi CLI args for a task / web-research / verification pane. */
export function paneFlags(
	paths: SubagentPaths,
	opts: { watchdog: boolean; detailsRequired?: boolean; writeOptions?: DeliverableWriteOptions },
): string[] {
	const args = [
		`--${PANE_FLAGS.pane}`,
		`--${PANE_FLAGS.exitFile}`,
		paths.exitFile,
		`--${PANE_FLAGS.done}`,
		paths.done,
		`--${PANE_FLAGS.debugLog}`,
		`${paths.dir}/signals.log`,
		`--${PANE_FLAGS.artifact}`,
		paths.artifactPath,
		`--${PANE_FLAGS.commitGuard}`,
		"off",
	];
	const chunkChars = resolveChunkChars(
		opts.writeOptions === undefined ? undefined : resolveDeliverableWriteLimit(opts.writeOptions),
	);
	if (chunkChars !== undefined) args.push(`--${PANE_FLAGS.chunkChars}`, chunkChars);
	if (opts.detailsRequired) args.push(`--${PANE_FLAGS.details}`);
	if (opts.watchdog) args.push(`--${PANE_FLAGS.watchdog}`);
	return args;
}
