/**
 * Pane contract, read from pi CLI flags instead of process.env.
 *
 * The launcher (pi-kit/packages/tmux-subagent) starts a sub-agent pane and needs watchdog to run the
 * wrap-up chain there. Env cannot carry that: pi copies process.env into every child, so a pi that the
 * pane itself starts inherits the same values, and its ON_STOP chain would then kill the PARENT pane and
 * mark the parent's run finished. argv belongs to one process, so the inheritance stops there.
 *
 * Values stay readable from env for a person who exports them in their own shell — the flag simply wins.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getPiOrNull } from "./state.ts";

export const PANE_FLAGS = {
	config: "pi-kit-watchdog-config",
	onStop: "pi-kit-watchdog-on-stop",
	pidfile: "pi-kit-watchdog-pidfile",
} as const;

const DECLARATIONS: Array<[string, string]> = [
	[
		PANE_FLAGS.config,
		'Watchdog start config for this session, same tokens as /watchdog (e.g. "timeout=5 max=50 mode=keep").',
	],
	[PANE_FLAGS.onStop, "Shell chain to run once when the model stops the watchdog (sub-agent wrap-up)."],
	[PANE_FLAGS.pidfile, "File where the stop path records its pid, so only the intended pi may run the wrap-up chain."],
];

/** Must be called from the factory: pi refuses a --flag nobody registered. */
export function registerPaneFlags(pi: ExtensionAPI): void {
	for (const [name, description] of DECLARATIONS) {
		pi.registerFlag(name, { type: "string", description });
	}
}

/**
 * Flag first, env second. pi fills flag values only after extensions load, so this is not callable
 * from the factory — getPiOrNull() keeps an early call honest instead of throwing.
 */
function flagValue(name: string): string | undefined {
	const pi = getPiOrNull();
	if (!pi) return undefined;
	const value = pi.getFlag(name);
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const orNone = (v: string | undefined): string | undefined => v?.trim() || undefined;

export function paneConfig(): string | undefined {
	return flagValue(PANE_FLAGS.config) ?? orNone(process.env.PI_WATCHDOG);
}

export function paneOnStop(): string | undefined {
	return flagValue(PANE_FLAGS.onStop) ?? orNone(process.env.PI_WATCHDOG_ON_STOP);
}

export function panePidfile(): string | undefined {
	return flagValue(PANE_FLAGS.pidfile) ?? orNone(process.env.PI_WATCHDOG_PIDFILE);
}
