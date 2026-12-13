import { describe, expect, it } from "vitest";
import {
	EXACT_REPEAT_BLOCK_AT,
	exactRepeatBlockMessage,
	measureExactRepeatStreak,
	measureSilentStreak,
	STREAK_BLOCK_AT,
	shapeOf,
	streakBlockMessage,
} from "../src/streak-guard";

type Entry = { type?: string; customType?: string; data?: unknown; message?: { role?: string; content?: unknown } };

function textPart(text: string) {
	return { type: "text", text };
}

function callPart(name: string, command: string) {
	return { type: "toolCall", id: "x", name, arguments: { command } };
}

function assistant(...parts: unknown[]): Entry {
	return { type: "message", message: { role: "assistant", content: parts } };
}

function user(text: string): Entry {
	return { type: "message", message: { role: "user", content: [textPart(text)] } };
}

describe("shapeOf", () => {
	it("reduces a command to program + subcommand", () => {
		expect(shapeOf("rg -l foo src/")).toBe("rg foo");
		// a quoted pattern is data, so grep stops at the program
		expect(shapeOf("grep -rn 'pattern' .")).toBe("grep");
		expect(shapeOf("git log --oneline -n 20")).toBe("git log");
		expect(shapeOf("git status")).toBe("git status");
	});

	it("drops the variable tail of CLI reads so different queries share a shape", () => {
		const a = shapeOf("bun /Users/x/Projects/pi-vcc/cli/main.ts recall /sessions/a.jsonl --query 'open args'");
		const b = shapeOf("bun /Users/x/Projects/pi-vcc/cli/main.ts recall /sessions/a.jsonl --query 'shim 消失'");
		expect(a).toBe(b);
		expect(a).toBe("bun main.ts recall");
	});

	it("skips navigation segments and judges the real command", () => {
		expect(shapeOf("cd /work && sed -n '1,80p' src/watchdog.ts")).toBe("sed");
		expect(shapeOf("cd /a; cd /b | rg x")).toBe("rg x");
	});

	it("skips wrappers and env assignments", () => {
		expect(shapeOf("FOO=1 rg x .")).toBe("rg x");
		expect(shapeOf("nohup bun server.ts start")).toBe("bun server.ts start");
		expect(shapeOf("timeout 30 rg x .")).toBe("rg x");
	});

	it("treats path/quoted arguments as data, not subcommands", () => {
		expect(shapeOf("sed -n '1,5p' src/x.ts")).toBe("sed");
		expect(shapeOf('cat "$HOME/file"')).toBe("cat");
		expect(shapeOf("wc -l")).toBe("wc");
	});

	it("returns null for navigation-only commands", () => {
		expect(shapeOf("cd /somewhere")).toBeNull();
		expect(shapeOf("")).toBeNull();
	});
});

describe("measureSilentStreak", () => {
	it("counts consecutive same-shape silent bash calls from the branch tail", () => {
		const branch: Entry[] = [
			user("go"),
			assistant(callPart("bash", "bun main.ts recall q1")),
			assistant(callPart("bash", "bun main.ts recall q2")),
			assistant(callPart("bash", "bun main.ts recall q3")),
		];
		expect(measureSilentStreak(branch, "bun main.ts recall")).toBe(3);
	});

	it("stops counting at assistant text — one line of progress resets the streak", () => {
		const branch: Entry[] = [
			user("go"),
			assistant(callPart("bash", "bun main.ts recall q1")),
			assistant(textPart("still no match, trying another keyword"), callPart("bash", "bun main.ts recall q2")),
			assistant(callPart("bash", "bun main.ts recall q3")),
		];
		expect(measureSilentStreak(branch, "bun main.ts recall")).toBe(1);
	});

	it("stops counting at a user message", () => {
		const branch: Entry[] = [
			assistant(callPart("bash", "rg 'x' .")),
			assistant(callPart("bash", "rg 'y' .")),
			user("status?"),
			assistant(callPart("bash", "rg 'z' .")),
		];
		expect(measureSilentStreak(branch, "rg")).toBe(1);
	});

	it("counts only the same shape — a different shape starts a new count", () => {
		const branch: Entry[] = [
			assistant(callPart("bash", "rg 'a' .")),
			assistant(callPart("bash", "rg 'b' .")),
			assistant(callPart("bash", "grep -c 'pattern' .")),
			assistant(callPart("bash", "rg 'd' .")),
		];
		expect(measureSilentStreak(branch, "rg")).toBe(1);
		// the grep call sits older than the newest rg, so it is no longer the running shape: 0
		expect(measureSilentStreak(branch, "grep")).toBe(0);
	});

	it("counts multiple identical calls inside one assistant message", () => {
		const branch: Entry[] = [
			assistant(callPart("bash", "bun main.ts recall q1"), callPart("bash", "bun main.ts recall q2")),
			assistant(callPart("bash", "bun main.ts recall q3")),
		];
		expect(measureSilentStreak(branch, "bun main.ts recall")).toBe(3);
	});

	it("ignores sibling non-bash tools instead of breaking the streak", () => {
		const branch: Entry[] = [
			assistant(callPart("bash", "rg 'a' .")),
			assistant(callPart("read", "/tmp/x"), callPart("bash", "rg 'b' .")),
			assistant(callPart("bash", "rg 'c' .")),
		];
		expect(measureSilentStreak(branch, "rg")).toBe(3);
	});

	it("ignores malformed or empty commands", () => {
		const branch: Entry[] = [
			assistant(callPart("bash", "cd /only")),
			assistant({ type: "toolCall", id: "x", name: "bash", arguments: {} }),
			assistant(callPart("bash", "rg 'a' .")),
			assistant(callPart("bash", "rg 'b' .")),
		];
		expect(measureSilentStreak(branch, "rg")).toBe(2);
	});

	it("skips non-message entries (custom, model changes)", () => {
		const branch: Entry[] = [
			{ type: "custom", customType: "bash-guard-framing", data: {} },
			{ type: "model_change" },
			assistant(callPart("bash", "rg 'a' .")),
			assistant(callPart("bash", "rg 'b' .")),
		];
		expect(measureSilentStreak(branch, "rg")).toBe(2);
	});
});

describe("STREAK_BLOCK_AT and message", () => {
	it("sits above the replayed normal-session max (28) for varying-args loops", () => {
		expect(STREAK_BLOCK_AT).toBe(35);
	});

	it("blocks identical repeats at 3", () => {
		expect(EXACT_REPEAT_BLOCK_AT).toBe(3);
	});

	it("tells the model both what went wrong and the way out", () => {
		const msg = streakBlockMessage(3);
		expect(msg).toContain("same kind of command");
		expect(msg).toContain("no commentary");
		expect(msg).toContain("one short line");
		expect(msg).toContain("read` tool");
	});

	it("exact-repeat message names the byte-for-byte repeat and the way out", () => {
		const msg = exactRepeatBlockMessage(3);
		expect(msg).toContain("exact same command");
		expect(msg).toContain("same result");
		expect(msg).toContain("one short line");
	});
});

describe("measureExactRepeatStreak", () => {
	it("counts identical commands only — varying args do not extend the streak", () => {
		const branch: Entry[] = [
			assistant(callPart("bash", "npx vitest run tests/a.test.ts")),
			assistant(callPart("bash", "npx vitest run tests/b.test.ts")),
			assistant(callPart("bash", "npx vitest run tests/a.test.ts")),
		];
		expect(measureExactRepeatStreak(branch, "npx vitest run tests/a.test.ts")).toBe(1);
	});

	it("counts consecutive identical commands back to 3+", () => {
		const cmd = "npx vitest run > /tmp/vt.log 2>&1";
		const branch: Entry[] = [
			assistant(callPart("bash", cmd)),
			assistant(callPart("bash", cmd)),
			assistant(callPart("bash", cmd)),
		];
		expect(measureExactRepeatStreak(branch, cmd)).toBe(3);
	});

	it("resets at assistant text like the shape streak", () => {
		const cmd = "npx vitest run";
		const branch: Entry[] = [
			assistant(callPart("bash", cmd)),
			assistant(textPart("checking"), callPart("bash", cmd)),
			assistant(callPart("bash", cmd)),
		];
		expect(measureExactRepeatStreak(branch, cmd)).toBe(1);
	});

	it("a different command breaks the run", () => {
		const branch: Entry[] = [assistant(callPart("bash", "cmd-a")), assistant(callPart("bash", "cmd-b"))];
		expect(measureExactRepeatStreak(branch, "cmd-a")).toBe(0);
	});

	function callPartNoArgs(name: string) {
		return { type: "toolCall", id: "x", name, arguments: {} };
	}

	it("an edit between identical runs only discards pre-edit repeats — post-edit repeats still count", () => {
		const cmd = "npx -y -p typescript tsc --noEmit 2>&1 | tail -5 && echo DONE";
		// two pre-edit repeats are discarded, but the two post-edit ones still accumulate
		const branch: Entry[] = [
			assistant(callPart("bash", cmd)),
			assistant(callPart("bash", cmd)),
			assistant(callPartNoArgs("edit")),
			assistant(callPart("bash", cmd)),
			assistant(callPart("bash", cmd)),
		];
		expect(measureExactRepeatStreak(branch, cmd)).toBe(2);
	});

	it("edit then 3 identical silent reruns reaches the block threshold", () => {
		const cmd = "npm test";
		const branch: Entry[] = [
			assistant(callPart("bash", cmd)),
			assistant(callPartNoArgs("edit")),
			assistant(callPart("bash", cmd)),
			assistant(callPart("bash", cmd)),
			assistant(callPart("bash", cmd)),
		];
		expect(measureExactRepeatStreak(branch, cmd)).toBe(3);
	});

	it("a write also acts as a state boundary", () => {
		const branch: Entry[] = [
			assistant(callPart("bash", "npm test")),
			assistant(callPartNoArgs("write")),
			assistant(callPart("bash", "npm test")),
		];
		expect(measureExactRepeatStreak(branch, "npm test")).toBe(1);
	});

	it("edit and bash calls inside one message are scanned chronologically", () => {
		const cmd = "npm test";
		// edit precedes the two bash calls in the same message: the post-edit repeats count
		const branch: Entry[] = [assistant(callPartNoArgs("edit"), callPart("bash", cmd), callPart("bash", cmd))];
		expect(measureExactRepeatStreak(branch, cmd)).toBe(2);
		// bash calls before the edit in one message: only the post-edit one counts
		const branch2: Entry[] = [assistant(callPart("bash", cmd), callPartNoArgs("edit"), callPart("bash", cmd))];
		expect(measureExactRepeatStreak(branch2, cmd)).toBe(1);
	});
});
