---
created_at: 2026-12-14
updated_at: 2026-12-18
topic: advisor-readonly-fence-lost
status: resolved
affected_modules: [packages/tmux-subagent/src/launch/advisor-fork.ts, packages/tmux-subagent/README.md, packages/bash-guard/src/read-only.ts]
tags: [advisor, read-only, bash-guard, PI_BASH_GUARD_MODE, no-extensions, stale-doc, migration-finding]
---

# Advisor bash fence: died with the fork refactor, zero-tools interlude, fenced read-only returned (2026-12-18)

## 1. Context & Problem

`packages/tmux-subagent/README.md` (line ~96, Chinese) still states that starting an advisor injects
`PI_BASH_GUARD_MODE=advisor`, so bash-guard fences the advisor's bash to a read-only allowlist. The
comment-cleanup pass in the pi-kit migration found no code that does this, and the constant
`ENV_BASH_GUARD_MODE` in `src/core/env.ts` had zero references. Question: is the doc stale, or is a
protection missing?

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt**: assume `PI_BASH_GUARD_MODE=advisor` alone fences a pane.
  - **Failure Reason**: the variable is only read by the bash-guard **extension**
    (`packages/bash-guard/src/read-only.ts`, `MODE_ENV = "PI_BASH_GUARD_MODE"`). The advisor pane launches
    with `pi --no-extensions`, so bash-guard is not loaded there and the variable is inert. Absent
    extension = no fence, silently.
- **Attempt**: blame the migration for removing it.
  - **Failure Reason**: it was already gone upstream. `git log -S PI_BASH_GUARD_MODE` in
    `~/Projects/pi-extension-tmux-subagent`: added by `b897576` (2026-10-06, "fence advisor bash to
    read-only forensics") as `advisor` mode's `extraEnvArgs: () => ["-e", \`${ENV_BASH_GUARD_MODE}=advisor\`]`,
    then deleted by `3f97f74` (2026-11-09, "refactor(advisor): fork the main transcript instead of the
    brief/vcc pipeline") when the advisor mode left the brief/preset framework. The constant and the
    README paragraph survived as leftovers.

## 3. Decision & Verified Solution

**Status: RESOLVED 2026-12-15 — chose option D, stronger than A/B/C below: strip ALL built-in tools.**

**Option D (shipped)**: add `--tools submit_verdict` to the pane command in `launchAdvisorFork`
(`advisor-fork.ts`, `piCommand`). Plain names replace the whole selection, so the pane declares exactly
one tool: `submit_verdict`. No `read`/`bash`/`edit`/`write`/`grep` — the advisor judges from the
transcript text alone. The verdict artifact is still written by the extension handler, not the model.
Trade-off accepted: the advisor can no longer double-check anything on disk.

Historical gap description (pre-fix):

What actually bounds the advisor pane today (`src/launch/advisor-fork.ts`, pane command at ~line 95):

```
pi --no-extensions -e <src/launch/verdict-extension.ts> --fork <main-session.jsonl> \
   --model <advisorModel> "<consultation prompt>" 2> <run dir>/log
```

- Injected env: `PI_SUB_EXIT_FILE`, `PI_SUB_DONE`, `PI_SUB_SOCKET`, `PI_SUB_VERDICT_ARTIFACT`,
  `PI_SUBAGENT_DEBUG`. No `PI_SUBAGENT`, no `PI_SUB_WRITE_WHITELIST` → the write fence and
  `deliverable_append` are not registered in that pane.
  **[SUPERSEDED 2026-12-14]** those now travel as `--pi-kit-exit` / `--pi-kit-done` / `--pi-kit-socket` /
  `--pi-kit-verdict` / `--pi-kit-debug`; the conclusion is unchanged (still no write fence there).
- No `--tools` / `--exclude-tools` → the pane kept pi's default tools (`read`, `bash`, `edit`, `write`,
  `grep`) plus `submit_verdict`. **[FIXED 2026-12-15]** see Option D above.
- Remaining guards: prompt text only ("You only judge - never start or continue the executor's work",
  `advisor-fork.ts:35` and `verdict-extension.ts:85`), one round, 30-minute hard cap (`ADVISOR_TIMEOUT_MS`),
  `kill-session` after the verdict, and the pane-died hook as the crash backstop.

Why it mattered before: the fork reads the whole transcript, so every extra turn re-sends it.
`b897576` measured advisor sessions at a mean 20.5 bash calls vs 4.9 read calls, 114/126 runs
bash-dominant, with real cases of running package-manager tests and reading huge binaries.

Options if the fence should come back (pick one, small diff):

| Option | Change | Result |
|---|---|---|
| A | add `--exclude-tools`, `write,edit` to the pane command | no file writes at all; bash redirection still free |
| B | add `-e <bash-guard>/src/index.ts` **and** `-e PI_BASH_GUARD_MODE=advisor` to the pane command (re-add the constant) | real command-level read-only bash, like `b897576` |
| C | A + B | both |
| D | `--tools submit_verdict` on the pane command | zero built-in tools; judge from transcript text alone (**SHIPPED**) |

B was the only pre-D option that stopped the measured failure modes, because they arrived through bash.
The env-var coupling was intentional in that design: bash-guard owns the semantics, tmux-subagent only
states the mode, and if bash-guard is missing the variable is simply never read.

`README.md` line ~96 was corrected together with the fix (2026-12-15).

**REVERSED 2026-12-18**: option D proved too strict — the advisor could not double-check the
transcript against disk at all. Shipped instead: `--tools submit_verdict,read,grep,bash` plus
bash-guard explicitly loaded into the pane (`-e pi-kit-bash-guard/src/index.ts` and
`--pi-kit-bash-guard-mode advisor`, the flag form), so bash is read-only again while edit/write
stay out. A round budget bounds the new freedom: `piKit.tmuxsubagent.advisorMaxRounds`
(default 4, 0 = unlimited), counted as assistant messages in verdict-extension.ts (one batched
tool-call round = one round); budget or 3 nudges spent → one forced-submit turn → exit 98.
30-minute `ADVISOR_TIMEOUT_MS` unchanged.

## 4. Hard Constraints for Future AI

- The advisor's bash is read-only ONLY because bash-guard is explicitly loaded into the pane with
  `--pi-kit-bash-guard-mode=advisor`. Under plain `--no-extensions` no fence exists — never claim
  read-only without that flag AND the `-e bash-guard` load.
- NEVER re-add `PI_BASH_GUARD_MODE` injection without also loading bash-guard into the pane, or the
  injection is a silent no-op.
- NEVER give the advisor `edit`/`write`, and NEVER load any other wrap-up extension (watchdog) into
  the pane: submit_verdict must stay the single completion channel.
- NEVER trust any doc as evidence of behavior; the promise audit runs against code lines.
- `--tools` with plain names replaces the WHOLE selection: name every tool you want to keep, or the pane
  loses it.
