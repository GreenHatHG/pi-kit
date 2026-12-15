/**
 * Every main-session pi.on(...) goes through onEvent, so each registration states where it lives and
 * what it does at the call site. Exception: src/launch/verdict-extension.ts calls pi.on directly — it
 * loads in the pane with --no-extensions, outside this package's module graph.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function onEvent(
	pi: ExtensionAPI,
	event: string,
	_meta: { where: string; note: string },
	handler: unknown,
): void {
	// pi.on's overloads make Parameters<> pick up only the last one, so cast instead of going generic
	(pi.on as (e: string, h: unknown) => unknown)(event, handler);
}
