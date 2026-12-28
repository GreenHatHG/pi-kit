import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveVerification, setSessionVerification, writeVerificationConfig } from "../core/config";
import { onEvent } from "../registry";

function paintStatus(ctx: ExtensionContext): void {
	const cfg = resolveVerification();
	const theme = ctx.ui.theme;
	const label = cfg.enabled ? "verification:on" : "verification:off";
	const text = cfg.scope === "session" ? `${label} (session)` : label;
	try {
		ctx.ui.setStatus("verification", cfg.enabled ? theme.fg("accent", text) : theme.fg("muted", text));
	} catch {
		/* the status bar can be unavailable outside a TUI */
	}
}

export function setupVerificationSettings(pi: ExtensionAPI): void {
	pi.registerCommand("verification", {
		description:
			"Toggle the verification gate for this session only: /verification [on|off]. Add --global to persist to settings.json",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const isGlobal = tokens.includes("--global");
			const words = tokens.filter((t) => t !== "--global");
			const bad = words.find((w) => w !== "on" && w !== "off");
			if (bad) {
				ctx.ui.notify(`usage: /verification [on|off] [--global] (got "${bad}")`, "error");
				return;
			}
			const next = words.length > 0 ? words[0] === "on" : !resolveVerification().enabled;
			if (isGlobal) {
				try {
					writeVerificationConfig({ enabled: next });
				} catch (err) {
					ctx.ui.notify(
						`Failed to write verification config: ${err instanceof Error ? err.message : String(err)}`,
						"error",
					);
					return;
				}
				setSessionVerification(undefined);
				ctx.ui.notify(
					next
						? "verification gate on globally (settings.json) — this session follows the global value"
						: "verification gate off globally (settings.json) — this session follows the global value",
					"info",
				);
			} else {
				setSessionVerification(next);
				ctx.ui.notify(
					next
						? "verification gate on for this session only (settings.json untouched)"
						: "verification gate off for this session only (settings.json untouched)",
					"info",
				);
			}
			paintStatus(ctx);
		},
	});

	const paint = (_event: unknown, ctx: ExtensionContext) => {
		paintStatus(ctx);
	};
	onEvent(
		pi,
		"session_start",
		{
			where: "tools/verification-settings.ts:footer status",
			note: "Show the verification gate's on/off state in the footer at session start",
		},
		paint,
	);
}
