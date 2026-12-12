import { getGlobals } from "./state.ts";

// Reads go through the process-global carrier (see state.ts): pi's jiti loader can instantiate
// this file into several module graphs in one process, and module-level Sets would split the state.
export function getExpandedHintIds(): Set<string> {
	return getGlobals().expandedHintIds;
}

export function getExpandedCardIds(): Set<string> {
	return getGlobals().expandedCardIds;
}
