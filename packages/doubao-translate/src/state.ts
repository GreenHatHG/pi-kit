import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const STATE_FILE = `${process.env.HOME ?? ""}/.pi/agent/cache/doubao-translate-state.json`;

export function loadShowZh(): boolean {
	try {
		const raw = JSON.parse(readFileSync(STATE_FILE, "utf8")) as { showZh?: boolean };
		return raw.showZh === true;
	} catch {
		return false;
	}
}

export function saveShowZh(showZh: boolean): void {
	try {
		mkdirSync(dirname(STATE_FILE), { recursive: true });
		writeFileSync(STATE_FILE, JSON.stringify({ showZh }));
	} catch {
		// state just won't persist
	}
}
