---
created_at: 2026-12-16
updated_at: 2026-12-16
topic: qmd-index-migration
status: resolved
affected_modules: [packages/qmd-index, docs/migration-plan.md]
tags: [qmd-index, migration, batch-5, strict-flags, knip, biome, real-pi, qmd, file-lock, unboxexec]
---

# qmd-index migration into pi-kit: checks, comment pass, real-pi proof

## 1. Context & Problem

Batch 5+ of `docs/migration-plan.md` (capability/environment packages): re-home
`~/Projects/pi-qmd-index` (single 172-line `index.ts`, zero tests, ESM) into
`packages/qmd-index`, behavior unchanged. Same recipe as doubao-translate /
tool-token-est / commit-guard. The extension collects `write`/`edit` dirty paths on
`tool_call`, then runs a full `qmd update` + `qmd embed` on `agent_settled` (fallback:
`session_shutdown`), with a machine-wide `/tmp/qmd-index.lock` so concurrent pi agents
never overlap a full rescan.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt**: per-write indexing (run qmd on every write/edit).
  - **Failure Reason**: wasteful and racy. Correct pattern: collect dirty paths in a Set,
    flush once on `agent_settled` (pi fires it only when no retry/compaction/queued
    follow-up remains).
- **Attempt**: delete handling via watching `bash` for `rm`.
  - **Failure Reason**: unnecessary. Verified live: `qmd update` full rescan prunes deleted
    files. No special-case code.
- **REVERSED (2026-11-05): per-collection env scoping** (`QMD_INDEX_COLLECTION` → `-c`,
  `QMD_INDEX_EMBED_TIMEOUT`).
  - **Failure Reason**: user decided update is always full-machine. Partially reversed
    2026-12-03: `QMD_INDEX_COMMAND` (spawn argv prefix) is the ONE sanctioned env var.
- **Gotcha**: `qmd update --pull` is a silent no-op — help text advertises it, qmd's
  `handleUpdateCommand` drops it. Never forward `--pull`.
- **Gotcha**: file counts in the status line are wrong with a dedup Set across multiple
  agents — status stays generic (`updating index…`); real counts come from parsing qmd
  output into the post-run entry.
- **Gotcha**: qmd output has ANSI codes; strip with `/\x1b\[[0-9;]*m/g` before regex
  parsing. `qmd embed`'s progress bar control sequences (`[?25l`, `]9;4;…`) are NOT fully
  stripped, but the `✓ Embedded N/M chunks` line still matches, so summaries stay correct.
- **Gotcha (SRT sandbox)**: a plain `spawn("qmd", …)` from pi inside SRT fails — qmd is not
  in `unboxexec_allowed_commands`. Must go through the hop: `enclave unboxexec -- qmd update`.
  The auto-detected default (`ENCLAVE_SANDBOX=1` → hop) handles this.
- **Gotcha (SRT sandbox)**: env vars do NOT survive the `enclave unboxexec` hop (argv only).
  This affects the child qmd process's env, not the extension (pi's own env is intact).
- **Gotcha**: summary regexes must match qmd's EXACT lines: update's
  `Indexed: N new, N updated, N unchanged, N removed`, embed's `✓ Embedded N/M chunks …`.
- **Gotcha (tests)**: the machine lock is `/tmp/qmd-index.lock` — the USER's real sessions
  use it. `acquireLock`/`releaseLock` take an injectable path, and the extension takes
  `options?: { lockPath }` as a test seam, so tests never touch the real lock or real qmd
  (`QMD_INDEX_COMMAND` points at `test/fixtures/fake-qmd.mjs`, which logs each subcommand).
- **Gotcha**: this session ran inside SRT, so `QMD_INDEX_COMMAND` was already set to the
  hop in the environment — tests MUST stub it or they would spawn real qmd through the hop.

## 3. Decision & Verified Solution

- **Chosen Approach**: re-home with the established recipe; split the single file into
  testable modules (matches the doubao-translate / tool-token-est shape):
  - `src/summarize.ts` — pure: `stripAnsi`, `tail`, `summarize` (exact-line regexes)
  - `src/lock.ts` — `acquireLock(path, attempts)` / `releaseLock(path)`, `/tmp/qmd-index.lock`
    default, `wx` + pid write, stale > 10 min auto-broken, bounded retry
  - `src/qmd.ts` — `qmdCommand()` (env override → sandbox hop → plain) + `runQmd(args,
    timeoutMs, prefix)` (pipes + timeout SIGKILL, never rejects)
  - `src/index.ts` — thin wiring: entry renderer (`qmd-index` custom type, dim collapsed
    summary / raw expanded output), dirty Set, single-flight `flush` with re-queue on
    failure, `tool_call` collector, `agent_settled` + `session_shutdown` flush
- **Behavior unchanged**: lock semantics, dedup, re-queue-on-failure, generic status,
  ANSI-stripped parsed summaries, `QMD_INDEX_COMMAND` override + sandbox auto-detect,
  timeouts (update 300s / embed 180s). Strict flags only added `argv[0]` undefined guard
  and the injected `lockPath`/`prefix` params (test seams, no behavior change).
- **Checks**: `pnpm typecheck` clean (strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes),
  `biome check` clean (fixed: useTemplate in `tail`, import order; schema pinned to CLI
  2.6.7), `pnpm knip` clean (dropped unused `LOCK_STALE_MS` export), 27/27 vitest tests
  (summarize 8, lock 5, qmd 7, extension 7 — the original package had ZERO tests).
- **Real-pi 1.9.0 proof (2026-12-16, fake qmd so the real index was never touched)**:
  - Headless (`--mode json --no-extensions -e <workspace copy>`, prompt forces one write):
    exit 0, empty stderr, fake qmd log shows `update` → `embed` after `agent_settled`, one
    `entry_appended` with `customType: qmd-index` and correctly parsed
    `{"summary": "Files: 2 new, 1 updated · Vectors: 2 added", "output": …}` (ANSI stripped).
  - Real TUI (tmux pane, same flags): pane shows `qmd index: Files: 2 new, 1 updated ·
    Vectors: 2 added` after the write; fake log confirms exactly one update + one embed.
- **Parity**: comment-stripped source is a 1:1 re-home of the original; the only code
  deltas are the two injected test-seam params and the strict-flag `argv[0]` guard.

## 4. Hard Constraints for Future AI

- NEVER run qmd per-write; ALWAYS batch into one flush on `agent_settled` (fallback flush
  on `session_shutdown`).
- NEVER re-add per-collection `process.env` config (`-c` scoping); updates are always
  full-machine. `QMD_INDEX_COMMAND` (spawn argv prefix) is the ONLY sanctioned env var.
- Inside SRT (`ENCLAVE_SANDBOX=1`), ALWAYS spawn qmd via `enclave unboxexec -- qmd`; NEVER
  spawn plain `qmd`.
- ALWAYS take `/tmp/qmd-index.lock` before spawning qmd; skip and retry if held (never
  block). NEVER pass `--pull` to `qmd update` (silent no-op). NEVER add delete-handling
  code (full rescan prunes missing files).
- NEVER show computed file counts in the status line; parsed counts live in the entry only.
- NEVER block the UI thread: spawn with pipes + timeout + SIGKILL, never `execSync`.
- Tests MUST inject `lockPath` and stub `QMD_INDEX_COMMAND` — never touch the user's real
  lock or real qmd.
- ALWAYS register the extension via `settings.json` `"packages"` array, not `"extensions"`.

### Migrated knowledge (now lives in this doc + README; original handover stays in `~/Projects/pi-qmd-index/docs/ai-context/handovers/` until the old package is retired)

- Design: machine-wide lock (concurrent pi agents, full rescan), flush-on-settle batching,
  summary parsing contract, sandbox hop invocation, install path.
- Pending (same as the other batch-5 packages): the `~/.pi/agent/settings.json` entry still
  points at `../../projects/pi-qmd-index`; switch it to the workspace copy only together
  with the other pending switches.
