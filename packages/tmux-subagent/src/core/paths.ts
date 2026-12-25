import { randomInt } from "node:crypto";
import { join } from "node:path";

export function kebab(s: string): string {
	return (
		s
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "task"
	);
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Parallel runs must never share a session, done channel, or run dir. */
export function shortId(): string {
	return Array.from({ length: 4 }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join("");
}

export interface SubagentPaths {
	session: string;
	done: string;
	dir: string;
	briefPath: string;
	artifactPath: string;
	detailsPath: string;
	exitFile: string;
	logPath: string;
}

export function resolvePaths(session: string): SubagentPaths {
	const dir = join("/tmp", `pi-sub-${session}`);
	return {
		session,
		done: `${session}-done`,
		dir,
		briefPath: join(dir, "brief.md"),
		artifactPath: join(dir, "result.md"),
		detailsPath: join(dir, "details.md"),
		exitFile: join(dir, "exit"),
		logPath: join(dir, "log"),
	};
}
