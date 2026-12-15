/**
 * Sub-agent self-check, inside the pane's own pi process.
 */
import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isWatchdogAvailable } from "../completion/profile";
import type { ProcessRole } from "../core/pane";
import { SOCKET, shQuote } from "../core/tmux";
import { onEvent } from "../registry";

/**
 * The launch asked for the watchdog profile (--pi-kit-watchdog) but no watchdog extension loaded here, so
 * nothing would ever end the run: the pane would sit there forever. Fail fast instead — write the exit code
 * and release the waiter. Probed at session_start because extension registration order is not guaranteed.
 */
export function setupSubagentSelfCheck(pi: ExtensionAPI, role: ProcessRole): void {
	if (!role.watchdog) return;

	onEvent(
		pi,
		"session_start",
		{
			where: "session/gate.ts:watchdog self-check",
			note: "Sub-agent pane has --pi-kit-watchdog but no watchdog extension: write exit=97 and send the done signal, so it fails fast instead of hanging",
		},
		async (_event: unknown, ctx: { ui: { notify(text: string, level: string): void } }) => {
			if (isWatchdogAvailable(pi)) return;
			ctx.ui.notify(
				"Sub-agent error: this pane was started with --pi-kit-watchdog but the watchdog extension is not loaded, so the wrap-up can't happen automatically. This delegation is marked failed (exit=97) and the waiter was told; check that pi-watchdog is installed for panes, or use the -p fallback path.",
				"warning",
			);
			// 97 = self-check failed: the waiter reads a missing result.md plus a non-zero exit
			if (role.exitFile) {
				try {
					writeFileSync(role.exitFile, "97\n");
				} catch {
					/* ignore */
				}
			}
			if (role.done) {
				// wait-for -S returns at once and the server remembers the signal, so a late waiter gets it
				pi.exec("sh", ["-c", `TMUX= tmux -L ${SOCKET} wait-for -S ${shQuote(role.done)}`]).catch(() => {});
			}
		},
	);
}
