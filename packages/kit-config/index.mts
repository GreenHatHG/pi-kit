// Shared runtime reader for the pi-kit settings section (settings.json `piKit` key,
// global ~/.pi/agent/settings.json + project .pi/settings.json merged by the host).
// Each plugin reads only its own subsection: `piKitSection(pi, "runlimit")` for
// piKit.runlimit. A subsection set for a plugin that is not installed is simply
// never read. Reads never throw: a missing/broken settings graph yields undefined,
// and scalar coercion falls back per field, so a broken key degrades to the default
// instead of disabling the plugin.

export type KitSection = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `<plugin>` subsection of `piKit`; undefined when settings are unavailable or the shape is wrong. */
export function piKitSection(
	pi: { getSettings(): unknown },
	plugin: string,
): KitSection | undefined {
	try {
		const kit = (pi.getSettings() as { piKit?: unknown } | undefined)?.piKit;
		if (!isRecord(kit)) return undefined;
		const section = kit[plugin];
		return isRecord(section) ? section : undefined;
	} catch {
		return undefined;
	}
}

export function kitBool(
	section: KitSection | undefined,
	key: string,
	fallback: boolean,
): boolean {
	const value = section?.[key];
	return typeof value === "boolean" ? value : fallback;
}

/** Whole numbers only; anything else (or below `min`) falls back. 0 is a valid value where allowed. */
export function kitInt(
	section: KitSection | undefined,
	key: string,
	fallback: number,
	min = 0,
): number {
	const value = section?.[key];
	if (typeof value !== "number" || !Number.isFinite(value) || value < min)
		return fallback;
	return Math.floor(value);
}

export function kitString(
	section: KitSection | undefined,
	key: string,
	fallback: string,
): string {
	const value = section?.[key];
	return typeof value === "string" && value.trim() !== "" ? value : fallback;
}

export function kitStringArray(
	section: KitSection | undefined,
	key: string,
	fallback: string[],
): string[] {
	const value = section?.[key];
	return Array.isArray(value) && value.every((item) => typeof item === "string")
		? (value as string[])
		: fallback;
}
