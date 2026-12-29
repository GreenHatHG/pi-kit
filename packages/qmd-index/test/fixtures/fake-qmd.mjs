// Test double for the qmd CLI. Logs each invocation (subcommand per line) to
// FAKE_QMD_LOG when set, so tests can assert call order without touching real qmd.
import { appendFileSync } from "node:fs";

const sub = process.argv[2];
if (process.env.FAKE_QMD_SLOW_MS) {
	await new Promise((r) => setTimeout(r, Number(process.env.FAKE_QMD_SLOW_MS)));
}
if (process.env.FAKE_QMD_LOG) {
	appendFileSync(process.env.FAKE_QMD_LOG, `${sub}\n`);
}
if (sub === "update") {
	if (process.env.FAKE_QMD_UPDATE_FAIL === "1") {
		process.stderr.write("boom\n");
		process.exit(1);
	}
	console.log("\x1b[32mIndexed:\x1b[0m 2 new, 1 updated, 3 unchanged, 0 removed");
} else if (sub === "embed") {
	if (process.env.FAKE_QMD_EMBED_FAIL === "1") {
		process.stderr.write("embed boom\n");
		process.exit(1);
	}
	console.log("✓ Embedded 2/2 chunks in 0.4s");
} else if (sub === "hang") {
	setInterval(() => {}, 1000);
}
