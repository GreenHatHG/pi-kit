/**
 * Where the full output of a guarded command is kept, so the model can read it in slices.
 *
 * pi's own truncation already writes a file when it fires; reusing that path avoids a second copy.
 * Only when there is none (the guard's byte limit is hit before pi's line cap) do we write our own
 * temp file, and `session_shutdown` removes the directory.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface OutputTruncation {
	truncated?: boolean;
	totalLines?: number;
	totalBytes?: number;
}

export interface OutputDetails {
	truncation?: OutputTruncation;
	fullOutputPath?: string;
}

export interface TempStorage {
	dir?: string | undefined;
	/** Shared by concurrent calls, so a second `tool_result` can't make a second directory. */
	dirPromise?: Promise<string> | undefined;
	nextFile: number;
}

/** Create the session temp dir once, and remember it so shutdown can remove it. */
async function ensureTempDir(tempDirs: Set<string>, storage: TempStorage): Promise<string> {
	if (storage.dir) return storage.dir;
	if (!storage.dirPromise) {
		storage.dirPromise = mkdtemp(join(tmpdir(), "pi-bash-guard-")).then((dir) => {
			storage.dir = dir;
			tempDirs.add(dir);
			return dir;
		});
	}
	const dir = await storage.dirPromise;
	storage.dir = dir;
	return dir;
}

/** Reuse the built-in truncation file when present; otherwise write the text to our own temp file. */
export async function resolveFullOutputPath(
	text: string,
	details: OutputDetails | undefined,
	builtinTruncated: boolean,
	tempDirs: Set<string>,
	storage: TempStorage,
): Promise<string> {
	if (builtinTruncated && details?.fullOutputPath) return details.fullOutputPath;
	try {
		const dir = await ensureTempDir(tempDirs, storage);
		const file = join(dir, `output-${storage.nextFile++}.txt`);
		await writeFile(file, text, "utf8");
		return file;
	} catch {
		return details?.fullOutputPath ?? "(temporary file unavailable)";
	}
}

/** Remove the temp directories this session created; called from `session_shutdown`. */
export async function cleanupTempDirs(tempDirs: Set<string>): Promise<void> {
	const dirs = [...tempDirs];
	tempDirs.clear();
	await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})));
}
