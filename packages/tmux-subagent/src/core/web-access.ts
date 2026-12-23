/**
 * Locate the pi-web-access package dir, so the web-research pane can load its entry with `--extension`.
 *
 * No absolute path is hard-coded: the checkout can sit anywhere. The piKit.tmuxsubagent.webAccessEntry
 * override is trusted absolutely — after expanding `~/` and resolving a relative value against the
 * agent dir (same convention as settings.json "packages"), this function returns its dirname even
 * when that path does not exist, and never falls back to node resolution or a sibling checkout.
 * Whether an entry file is actually there is the caller's check (modes/presets.ts looks for index.ts
 * under the dir and emits no --extension if missing).
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir, kitStringField } from "./config";

/** jiti (CJS transform) injects __filename; pure ESM has to fall back to import.meta.url. */
function selfModulePath(): string {
	if (typeof __filename === "string") return __filename;
	return fileURLToPath(import.meta.url);
}

/** This file is src/core/web-access.ts, so the package root is two levels up. */
function packageRoot(): string {
	return join(dirname(selfModulePath()), "..", "..");
}

/** sourceInfo.path is an extension entry file, so callers match tools on the package dir instead. */
export function resolveWebAccessDir(): string | undefined {
	const kitEntry = kitStringField("webAccessEntry");
	if (kitEntry) {
		// Same convention as settings.json "packages": relative paths resolve against the agent
		// dir (~/.pi/agent), never against pi's launch cwd — a cwd-relative check broke silently
		// whenever pi started outside ~/Projects/pi-kit.
		const expanded = kitEntry.startsWith("~/") ? join(homedir(), kitEntry.slice(2)) : kitEntry;
		return dirname(isAbsolute(expanded) ? expanded : join(agentDir(), expanded));
	}
	try {
		const req = createRequire(selfModulePath());
		return dirname(req.resolve("pi-web-access/package.json"));
	} catch {
		/* fallthrough */
	}
	const sibling = join(packageRoot(), "..", "pi-web-access");
	return existsSync(sibling) ? sibling : undefined;
}
