/**
 * The pane contract is CLI flags now (src/core/pane.ts), so tests set it by rewriting process.argv.
 * Node's argv is [execPath, scriptPath, ...userArgs] and the reader skips the first two, so the flags
 * go after both. Returns the restore function.
 */
export function useArgv(flags: string[]): () => void {
	const before = process.argv.slice();
	process.argv = [before[0] ?? process.execPath, before[1] ?? "", ...flags];
	return () => {
		process.argv = before;
	};
}
