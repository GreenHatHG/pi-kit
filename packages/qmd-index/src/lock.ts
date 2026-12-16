import { closeSync, openSync, statSync, unlinkSync, writeSync } from "node:fs";

export const LOCK_PATH = "/tmp/qmd-index.lock";
const LOCK_STALE_MS = 10 * 60_000;

// Whole-machine lock: qmd update is a full rescan, so concurrent pi agents
// must not run it at the same time.
export function acquireLock(path: string = LOCK_PATH, attempts = 2): boolean {
	try {
		const fd = openSync(path, "wx");
		writeSync(fd, String(process.pid));
		closeSync(fd);
		return true;
	} catch {
		if (attempts <= 0) return false;
		try {
			const st = statSync(path);
			if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
				unlinkSync(path);
				return acquireLock(path, attempts - 1);
			}
		} catch {
			// lock vanished between open and stat — bounded retry
			return acquireLock(path, attempts - 1);
		}
		return false;
	}
}

export function releaseLock(path: string = LOCK_PATH): void {
	try {
		unlinkSync(path);
	} catch {
		// already gone
	}
}
