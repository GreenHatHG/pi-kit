---
created_at: 2026-12-11
updated_at: 2026-12-11
topic: watchdog-real-pi-load-test
status: resolved
affected_modules: [packages/watchdog, pi, settings-json]
tags: [watchdog, load-test, pi-cli, print-mode, json-mode, agent_before_settle, migration-verification, batch-3]
---

# Watchdog real-pi load test: recipe, print-mode trap, and Batch 3 verification

## 1. Context & Problem

The migrated watchdog (pi-kit `packages/watchdog`, Batch 2 split + Batch 3 v3.1 in-boundary countdown) had 154/154 unit tests passing, but nobody had loaded it in a real pi process. We needed a repeatable way to load the pi-kit copy in real pi 1.9.0 and verify every v3.1 flow: proactive stop, idle→check→done, idle→check→continue (in-band continuation), status line, and `PI_WATCHDOG_ON_STOP`.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt**: verify behavior by reading `pi -p "<prompt>"` stdout (text print mode).
  - **Failure Reason**: stdout comes back EMPTY (0 bytes, exit 0) whenever the watchdog extension is loaded. This is a shared print-mode quirk with the tool's `terminate: true` ending — the OLD package (`~/projects/pi-watchdog`) behaves identically, so it is NOT a migration regression. Text mode proves nothing; `--mode json` is the source of truth.
- **Attempt**: assume pi loads the migrated package because it lives in the workspace.
  - **Failure Reason**: `~/.pi/agent/settings.json` still lists `../../projects/pi-watchdog` (the old v2 timer design). Real pi runs load the OLD copy unless you pass `-e <pi-kit path>`. Any "verification" without `-e` tested the wrong code.
- **Attempt**: make the model answer `continue` by giving it a two-step task.
  - **Failure Reason**: the model called `watchdog_decide done` on its own initiative (proactive stop), so no check ever fired. To exercise the check-answer path, the prompt must say "Do NOT call watchdog_decide on your own" and force an idle gap with work remaining.
- **Gotcha**: `qmdr query` inside the SRT sandbox fails with `SQLiteError: unable to open database file (errno 14)`.
  - **Failure Reason**: the index DB is not writable through the sandbox. Fallback: `ls docs/ai-context/handovers/` and match slugs by filename.

## 3. Decision & Verified Solution

- **Chosen Approach**: headless real-pi runs that load ONLY the pi-kit copy via `-e`, auto-start the watchdog through `PI_WATCHDOG`, and inspect the `--mode json` event stream by grepping entry types.
- **Key Changes**: none to source. Verification only. Migration state: Batch 2 + Batch 3 (3a, 3b-1..3b-3) all committed (7d10063 → be9e2f5); the plan's last unchecked "keep unchanged" box was behavior-verified anyway (decision turns, folding, cards, ON_STOP, `/watchdog on`).
- **Minimal Code / Command Reference**:

```bash
# Base load-test command (real pi, only the migrated package):
PI_WATCHDOG="timeout=3 max=2" pi --no-extensions \
  -e /Users/jooooody/Projects/pi-kit/packages/watchdog/index.ts \
  --no-context-files --no-session --mode json -p "<prompt>"

# What to grep in the JSON stream, per scenario:
# proactive stop:  "pi-watchdog:decision" (proactive:true) + "pi-watchdog:stopped"
# idle→check→done: "pi-watchdog:nudge" → watchdog_decide done → "pi-watchdog:fold"
# idle→check→continue (THE v3.1 path):
#   "pi-watchdog:nudge" → continue → "pi-watchdog:continuation" → real work turn runs → done
grep -o '"customType":"pi-watchdog:[^"]*"' out.json | sort | uniq -c
grep -o 'watchdog_decide","arguments":{[^}]*}' out.json

# ON_STOP hook (fires when the model stops the watchdog):
PI_WATCHDOG_ON_STOP="touch /tmp/wd-stop-file" pi ... ; ls /tmp/wd-stop-file

# Status line / UI (print mode shows none of this): run --mode rpc and read
# extension_ui_request lines: setStatus "watchdog" with text like "⏱▶ 0/1".

# Prompt pattern to force a "continue" answer (two-step task):
# "Step 1: <small work>, then reply 'step1 done' and stop. Do NOT call watchdog_decide
#  on your own. Step 2: only after the watchdog check arrives and you answer continue,
#  <second work>, then the task is finished."
```

- **Verified in real pi 1.9.0 (2026-12-11)**: env auto-start + status line `⏱▶ 0/1`; proactive stop with decision entry, `pi-watchdog:stopped` marker, ON_STOP exit file touched; idle→nudge→done with fold marker + decision record (`nudgeCount:1`); idle→nudge→continue with `pi-watchdog:continuation` entry, the second work turn actually ran, then a second check → done. The in-band continuation is real: no `agent_settled` revival send, no `triggerTurn` nudge — matches the v3.1 design in `20261120-watchdog-cross-plugin-coordination-redesign.md`.

## 4. Hard Constraints for Future AI

- NEVER judge watchdog output through `pi -p` text mode — it prints empty stdout with the extension loaded (old and new package alike). ALWAYS use `--mode json` and grep the event stream.
- ALWAYS pass `-e <pi-kit watchdog path>` with `--no-extensions` to test the migrated copy; settings.json still points at `../../projects/pi-watchdog` and will keep doing so until the Batch 5+ switch. When switching: replace that path with the pi-kit workspace path, and do NOT assume default loading before that.
- ALWAYS read UI state (status line, notifies) from `--mode rpc` `extension_ui_request` lines, not from print mode.
- When a test of the check-answer path shows no nudge, suspect a proactive stop first (grep `proactive:true`) before debugging the countdown.
