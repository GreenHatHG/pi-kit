import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	readGlobalVerification,
	resolveVerification,
	setProjectVerification,
	setSessionVerification,
	writeVerificationConfig,
} from "../core/config";
import { onEvent } from "../registry";

type SettingsShape = { piKit?: { tmuxsubagent?: { verificationEnabled?: unknown } } };

/**
 * The merged effective value (global + project, project only when the project is trusted), straight
 * from pi's own settings manager. undefined when unavailable — falls back to the global file read.
 */
function readMergedVerification(pi: ExtensionAPI): boolean | undefined {
	try {
		const kit = (pi.getSettings() as unknown as SettingsShape).piKit;
		const v = kit?.tmuxsubagent?.verificationEnabled;
		return typeof v === "boolean" ? v : undefined;
	} catch {
		return undefined;
	}
}

// Whether the inactive state was produced by this module: only then does "on" re-activate the tool,
// so a tool another extension or a CLI flag intentionally hid is never resurrected here.
let hiddenByUs = false;

/** Align the tool's visibility with the resolved switch; the change lands on the next agent turn. */
function reconcileToolVisibility(pi: ExtensionAPI): void {
	const shouldHide = !resolveVerification().enabled;
	let active: string[];
	try {
		active = pi.getActiveTools();
	} catch {
		return;
	}
	const isActive = active.includes("verification");
	if (shouldHide && isActive) {
		pi.setActiveTools(active.filter((name) => name !== "verification"));
		hiddenByUs = true;
	} else if (!shouldHide && !isActive && hiddenByUs) {
		pi.setActiveTools([...active, "verification"]);
		hiddenByUs = false;
	}
}

function paintStatus(ctx: ExtensionContext): void {
	const cfg = resolveVerification();
	const theme = ctx.ui.theme;
	const label = cfg.enabled ? "verification:on" : "verification:off";
	const text = cfg.scope === "global" ? label : `${label} (${cfg.scope})`;
	try {
		ctx.ui.setStatus("verification", cfg.enabled ? theme.fg("accent", text) : theme.fg("muted", text));
	} catch {
		/* the status bar can be unavailable outside a TUI */
	}
}

export function setupVerificationSettings(pi: ExtensionAPI): void {
	pi.registerCommand("verification", {
		description:
			"Toggle verification for this session only: /verification [on|off]. Add --global to persist to settings.json",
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
				reconcileToolVisibility(pi);
				if (next && !resolveVerification().enabled) {
					ctx.ui.notify(
						"verification on globally (settings.json) — the project .pi/settings.json still keeps it off",
						"info",
					);
				} else {
					ctx.ui.notify(
						next
							? "verification on globally (settings.json) — this session follows the global value"
							: "verification off globally (settings.json) — the tool is hidden from the model",
						"info",
					);
				}
			} else {
				setSessionVerification(next);
				reconcileToolVisibility(pi);
				ctx.ui.notify(
					next
						? "verification on for this session only (settings.json untouched)"
						: "verification off for this session only — the tool is hidden from the model",
					"info",
				);
			}
			paintStatus(ctx);
		},
	});

	onEvent(
		pi,
		"session_start",
		{
			where: "tools/verification-settings.ts:project setting + tool visibility",
			note: "Capture the merged (project-aware) verificationEnabled once per session and align tool visibility with it",
		},
		(_event: unknown, ctx: ExtensionContext) => {
			const merged = readMergedVerification(pi);
			// pi.getSettings() merges global+project, so a value from the global file looks project-set.
			// Attribute to project only when the merged value differs from the global file's own value.
			const effectiveGlobal = readGlobalVerification() ?? true;
			setProjectVerification(merged !== undefined && merged !== effectiveGlobal ? merged : undefined);
			reconcileToolVisibility(pi);
			paintStatus(ctx);
		},
	);
}
