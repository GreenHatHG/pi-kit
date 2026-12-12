export function isRestoredReason(reason: string | undefined): boolean {
	return reason === "resume" || reason === "fork";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
