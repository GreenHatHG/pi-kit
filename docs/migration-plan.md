# pi-kit Migration & Refactor Plan

> Status: design settled, Batch 1+2 done. **Superseded in part by v3.1 (2026-12-05)**: cross-plugin coordination moves to pi ≥0.87.0's `agent_before_settle` boundary, and the watchdog's countdown lives INSIDE the boundary handler (host awaits it; no revival send on `agent_settled`). Requires the pi 0.85.x → 0.87.1 upgrade first. See `docs/ai-context/handovers/watchdog/20261120-watchdog-cross-plugin-coordination-redesign.md`.
> Generated this session, after the grill process (Q1–Q7) plus the advisor-review REDIRECT corrections.

## 1. Settled Decisions

| # | Decision | Content |
|---|------|------|
| Q1 | Repo shape | Monorepo with pnpm workspace; packages stay independently installable and publishable |
| Q2 | Watchdog split | core (dumb timer, fires idle events) / policy (interactive nudge / tmux exit-file; v3.1: countdown in-boundary, + global continuation cap; revival send deleted) / enabler (`/watchdog on` + env, manual flip) |
| Q3 | Merge strategy | **No merges** — existing packages keep their identity and are only re-homed into the workspace |
| Q4 | Control surface | settings.json is the source of truth; `/kit` is a runtime-toggle UI only (never writes settings); guards support per-project overrides; no new env vars (keep `PI_WATCHDOG_ON_STOP`, which tmux scripts already rely on) |
| Q5 | Migration order | Incremental, watchdog first; old packages stay installed until the new ones reach parity, then old entries are removed from settings.json |
| Q6 | Contracts shape | types-only package, consumer devDependency + `import type`. **v3 change**: contracts type the `agent_before_settle` result (`{ entries, continue }`) instead of the `watchdog:check`/`watchdog:stopped` bus events — those are deleted under v3 once consumers migrate |
| Q7 | watchdog / pi-retry boundary | **Revised 2026-12-18 against upstream 0.11.6:** pi-retry handles retryable transport/provider errors, explicit `stopReason: "length"` continuations (uncapped), and one nudge for empty/thinking-only normal stops — so "truncation never enters pi-retry" was too broad. Watchdog keeps the nonempty normal stop that ends before the task is done, enabled by human judgment. Coexistence composition: `piRetry.messageFreeRetries: true` (inline, host-owned recovery — the default detached loop settles the failed spell and races the watchdog countdown), `piKit.watchdog.onError: "stop"` in the shared settings section, and pi-retry loaded before watchdog so its boundary booking is visible as `event.continue`. Exhausted retries stay terminal; watchdog never restarts a spent budget |

## 2. Layer Map (documented, not enforced)

- - **Resilience** (keep the stream alive): pi-retry, watchdog
- - **Safety / discipline**: bash-guard, run-limit, commit-guard
- - **Orchestration**: tmux-subagent (goal-mode stays where it is; not migrated into pi-kit)
- - **Observability**: pi-metrics (maplezzk, only this one is used), tool-token-est
- - **Capability / environment**: qmd-index, doubao-translate, kitmux, session-manager, web-access, vcc, command-history, context-inspector, pi-models

## 3. Hard Architectural Rules (confirmed after advisor review)

1. **watchdog must not nudge while a retry is pending**. Pi emits `agent_end` once per internal retry attempt; watchdog already reads the newest decision from each (`run-scan.ts:46`, `watchdog.ts:189-194`) — this behavior must be preserved.
2. **when watchdog is disabled, goal-mode / subagent completion paths must keep working**. v2: `wireWatchdog` handlers simply never fire without the events; v3: absence = no `agent_before_settle` handler registered. Both forms of "graceful absence" must be preserved.
3. **contracts are a behavior document, not just type names**. v2 semantics (`event.answer` slot, `watchdog:stopped` as cap-hit signal) are SUPERSEDED — the mutable answer slot was a last-writer-wins race. v3 semantics to document instead: boundary result composition (later handler's `continue` overrides; `undefined` passes through; handler throw keeps accumulated decisions; invalid entries wipe the whole dispatch), and mandatory entry-append when continuing after a done-reply (`canContinue` fails on assistant-last context).
4. **no "zero downstream requirements" promise**: these packages ship raw TypeScript (`main: index.ts`) loaded directly by pi. `import type` should be erased by the loader, but that needs one experiment: only after a standalone package that type-imports contracts installs and loads successfully does contracts publish; until then it stays workspace-internal.
5. settings persistence uses the existing `pi config` / `settings.json` / project `.pi/settings.json` model; `/kit` is a runtime toggle only.

## 4. Target Structure

```
pi-kit/
  docs/
    architecture.md        # layers + boundary rules + migration batches
    migration-plan.md      # this file
  packages/
    contracts/             # types-only，devDependency
      src/events.ts        # v3: agent_before_settle result types ({ entries, continue }); v2 bus-event types deleted after migration
    watchdog/              # Batch 2 splits core/policy/enabler
    run-limit/  commit-guard/  bash-guard/   # migrated one per batch, behavior unchanged
    goal-mode/             # dropped: NOT migrated; goal-mode stays in its original location
    tmux-subagent/
  pnpm-workspace.yaml
```

## 5. Batch Plan (each batch ≤10 files / ≤400 lines; stop after each batch for review + commit)

### Batch 1 — Scaffolding (current batch; no existing code touched)
- [ ] `pi-kit/` skeleton: `pnpm-workspace.yaml`, root `package.json`, `.gitignore`, short `README.md`
- [ ] `packages/contracts/`：`package.json` + `src/events.ts`（v3: types the `agent_before_settle` boundary result; the v2 bus-event answer-slot semantics are obsolete）+ `src/index.ts`
- [ ] `docs/architecture.md` (~80 lines)

### Batch 2 — Watchdog split
- [x] migrate watchdog source in (own batch; git accounting handled separately) — a6d95bc, db737af
- [x] core / policy / enabler split; behavior unchanged (153/153 tests pass at every commit)
  - 2b-1: decision-turn handlers (onToolCall, onAgentSettled) → `src/policy.ts` — 49d8527
  - 2b-2: external-check contract → `policy.ts`; `check.ts` becomes a re-export shim — c7b8a3e
  - 2b-3: PI_WATCHDOG_ON_STOP hook, pidfile, proactive-stop cards → `policy.ts` — 8346781
  - 2b-4: env auto-start (onSessionStart) → `src/enabler.ts` — 0583d2d
  - Resulting layout: `watchdog.ts` = lifecycle wiring (194 lines) · `policy.ts` = decision turns + external contracts (349) · `enabler.ts` = human on/off (46) · core timer stays in `countdown.ts` / `state.ts` / `check.ts`

### Batch 3 — watchdog v3.1 rewire (in-boundary countdown; current batch)
- [x] prerequisite: pi upgraded — `pi --version` = 1.9.0, `agent_before_settle` verified in dist types (2026-12-05)
- [x] 3-0: test runtime teaches real pi's boundary cadence (mockPi `runBeforeSettle`: entries committed, defined `continue` overrides, continued runs skip `agent_settled` and stay busy; `settleAfterRun` runs the boundary between `agent_end` and `agent_settled`)
- [x] 3a: answered-"continue" close moves from `agent_settled` to the new `agent_before_settle` handler (`policy.ts onBeforeSettle`): continuation sent in-band as an entry draft (`pi-watchdog:continuation` + `continue: true`), card written, window closed + state published before returning. Superseded test reads `event.outcome === "aborted"` / pending-messages / window flags — NOT `ctx.isIdle()`, which stays false through the whole boundary dispatch. 153/153 tests pass
- [x] 3b-1: full close-out (fold markers, cards, streak/mistake accounting) unified in `closeDecisionWindow`; outcome computed ONCE up front (`resolvedOutcome`: boundary `event.outcome === "aborted"` + pending messages + window flags — never `ctx.isIdle()` at the boundary, where the session reads busy through the whole dispatch) and the same value drives both the close drafts and the continuation decision; boundary is the primary closer for every outcome (stop answers reach it with the watchdog already soft-stopped — the window gate only, not liveness), `onAgentSettled` only closes when the boundary never ran (aborted runs) plus re-arm; mistake scan reads the session branch (`lastAssistantTextFromBranch`), not the settled payload. Regression test: aborted boundary supersedes a continue answer (superseded card + fold marker, no continuation). 154/154 tests pass. Env guard also sanitizes `PI_WATCHDOG_PIDFILE` so sub-agent test runs cannot fire the operator's ON_STOP chain (verifier exit-98 root cause)
- [x] 3b-2: the countdown lives IN the `agent_before_settle` handler (`countdown.ts runCountdown`): polls every 250ms, holds on editor text / key activity (deadline shifts, bounded by MAX_HOLD_MS = 60s), cancels instantly on a raw ESC byte (no stray nudge draft — host abort-suppression is only the backstop), spends the maxNudges budget (cap → auto-stop, `continue: false`-shaped: just no continuation), asks the external check in-band, then appends the nudge entry (`DECISION_MESSAGE_TYPE`, `details.exchangeId`) + `continue: true`. An external continue answer becomes a continuation-type entry (no window, folding keeps it whole) — the out-of-band `sendExternalContinuation` send is gone too
- [x] 3b-3: deleted `sendDecision`'s `sendMessage({triggerTurn:true, deliverAs:"steer"})`, `armCountdown`/`fireNudge`/`startTicker`/`waitingForIdle`, the `agent_settled` re-arm, and the state fields `timer`/`ticker`/`waitingForIdle`; `agent_settled` is now only the fallback closer for runs that skip the boundary (aborted) plus proactive-stop bookkeeping. Status phases: pause-before-counting (`currentPhase` checks paused flags first, the hold keeps the deadline set). Test cadence reworked: one settle call = run end + in-boundary countdown (+ nudge); the mock's `awaitHandler` advances the fake clock while a boundary handler blocks, mirroring the real event loop
- [x] keep unchanged: decision turns (`tool_call` gate), folding, decision cards, proactive-stop cards, tmux `PI_WATCHDOG_ON_STOP`, `/watchdog on` enabler (verified in real pi 1.9.0; see `docs/ai-context/handovers/watchdog/20261211-watchdog-real-pi-load-test.md`)

### Batch 4 — goal-mode: NOT migrating (dropped)
- [x] decided: goal-mode stays where it is; it will NOT be migrated into pi-kit (v2/v3 goal-mode plans are dropped)
- [x] ~~migrate goal-mode; v2 plan was contracts-typed bus events; v3 plan: goal-mode registers its own `agent_before_settle` handler (own ledger + own maxSends), `wireWatchdog` deleted~~

### Batch 5+ — remaining packages, one per batch
- [x] run-limit migrated (b1e72be → df0034e), behavior unchanged; 52/52 tests
- [x] bash-guard migrated + split (was 12 modules / 6.8k lines, `scan-guard.ts` 1298 and `read-only.ts` 789 alone broke review size):
  - `scan-guard.ts` → `shell-parse.ts` (segments/tokens/redirections) + `substitution.ts` (`$(…)`/backticks) + `heredoc.ts` (body masking) + `scan-detect.ts` (scan roots + block)
  - `read-only.ts` → `read-only.ts` (mode + judge) + `readonly-rules.ts` (allow/deny data) + `readonly-syntax.ts` (redirect judging)
  - `index.ts` → `index.ts` (wiring) + `framing.ts` (the two injected texts) + `output-file.ts` (full-output temp file)
  - no barrel re-exports: importers point at the real modules; flat `src/`
  - strict-config fallout only: `noUncheckedIndexedAccess` bounds are already guaranteed by each loop, so the fixes are `?? ""` / `!== undefined` no-ops; `ArgVerdict` became the discriminated union `{ok:true} | {ok:false; reason:string}` (every refusal already carried a reason, and the optional one broke the `tool_call` block result under `exactOptionalPropertyTypes`)
  - parity: 343/343 migrated tests = 343/343 original tests; a differential harness over 4,000 real commands from `~/.pi/agent/sessions` × 16 transforms (64,016 inputs) matched the original modules on every public function; real pi 1.9.0 `-e` runs produced byte-identical guard text for the output guard, the scan pre-block, the read-only fence, and the session-start framing (old and new copy side by side)
- [x] tmux-subagent migrated (packages/tmux-subagent): behavior unchanged, 92/92 tests (vitest, was `bun test`), strict flags + biome + knip clean, landmines-only comment pass (design intent → `docs/ai-context/handovers/tmux-subagent/20261214-tmux-subagent-migration-comment-cleanup.md`), verified in real pi 1.9.0 (batch wrap-up path: brief → result.md → exit 0 → reaper). Finding, NOT fixed: advisor's read-only bash fence died in upstream `3f97f74` (`20261214-advisor-readonly-fence-lost.md`).
- [x] tmux-subagent pane contract moved from env vars to CLI flags (`src/core/pane.ts`, `src/core/env.ts` deleted) — kills the leak that let a nested pi inside a pane write exit 97 into the parent run and steal its `result.md`.
- [x] tmux-subagent dead code deleted: `session/web-bootstrap.ts` + `--pi-kit-web` (never wired since upstream d82e00f); the web lookup lives in `src/core/web-access.ts`
- [x] pi-watchdog pane contract too: `PI_WATCHDOG` / `PI_WATCHDOG_PIDFILE` / `PI_WATCHDOG_ON_STOP` are now `--pi-kit-watchdog-config` / `-pidfile` / `-on-stop` (read in `packages/watchdog/src/pane.ts`, flag wins, env still honored for manual use). The launch uses **no `tmux -e` at all**. Verified in real pi 1.9.0 with the watchdog profile end-to-end (ON_STOP fired → exit 0 → deliverable intact). Lockstep requirement: the pane must load same-version `tmux-subagent` **and** `pi-watchdog`, or pi exits with `Unknown options: --pi-kit-…`.
- [x] pi-retry coexistence groundwork (2026-12-18): shared `piKit` settings section typed in `packages/contracts/src/config.ts`; watchdog `piKit.watchdog.onError: "nudge" | "stop"` (default `"nudge"`) — error row at the settle boundary with no booked continuation is terminal under `"stop"`, bounded-rescue under `"nudge"`; gate sits after the existing `event.continue` guard (an answered window still closes even when a recovery is booked). New vitest tests `packages/watchdog/tests/error-policy.test.ts`; suite 165/165, tmux-subagent 99/99, run-limit 52/52, typecheck + biome clean. Real-pi load tests: see `docs/ai-context/handovers/watchdog/` for this date. Real pi-retry coexistence still needs a live-host run
- [ ] **BLOCKING for using the workspace copy**: point `~/.pi/agent/settings.json` at `../../Projects/pi-kit/packages/tmux-subagent`. pi rejects unregistered options, so a pane loaded from the old copy exits 1 with `Unknown options: --pi-kit-pane, …` — main and pane must be the same version. (Same for bash-guard, commit-guard, and tool-token-est, whose switches are still pending.)
- [x] commit-guard migrated (packages/commit-guard): behavior unchanged, 22/22 tests, strict flags + biome + knip clean, landmines-only comment pass (design intent → `docs/ai-context/handovers/commit-guard/20261215-commit-guard-migration.md`), verified in real pi 1.9.0 (coach injection, tool-result reminder, widget, shutdown notify; `agent_settled` notify not observable headless — pi no-op UI context, old copy identical)
- [x] tool-token-est migrated (packages/tool-token-est): behavior unchanged, 13/13 tests (vitest, was `node --test`), strict flags + biome + knip clean, landmines-only comment pass (design intent → `docs/ai-context/handovers/tool-token-est/20261215-tool-token-est-migration.md`), verified in real pi 1.9.0 — TUI block rendered in a tmux-captured real TUI (`[tool result] ~6 tokens · 18 chars · o200k_base`), headless json run stays clean (the `ctx.mode !== "tui"` gate)
- [x] qmd-index migrated (packages/qmd-index): behavior unchanged, 27/27 new vitest tests (original had zero) over the split modules (summarize / lock / qmd; spawn prefix + lock path injected as test seams), strict flags + biome + knip clean, landmine-only comment pass (design intent → `docs/ai-context/handovers/qmd-index/20261216-qmd-index-migration.md`), verified in real pi 1.9.0 with a fake qmd — headless json run: `agent_settled` → `update` → `embed` → one parsed `qmd-index` entry, and a tmux-captured real TUI shows `qmd index: Files: 2 new, 1 updated · Vectors: 2 added`
- [x] doubao-translate migrated (packages/doubao-translate): behavior unchanged, 29/29 new vitest tests (original had zero) over the extracted pure modules (markdown / translate / controller; transport + state injected), strict flags + biome + knip clean, landmines-only comment pass (design intent → `docs/ai-context/handovers/doubao-translate/20261216-doubao-translate-migration.md`), verified in real pi 1.9.0 with the live doubao server — headless json run clean, real TUI shows original → »»» separator → »-prefixed translation, old copy renders the identical pattern (upstream quirk: original text appears twice — not a port regression)
- [x] pi-metrics migrated as packages/metrics (maplezzk, the other observability package): **trimmed, not parity** — only the used paths survived (on-stop display = the default config this setup runs; no config file existed, no neuralwatt installed, nothing consumes `tps:telemetry`). Kept: spinner clock, per-turn `tps` session entries, on-stop summary line, restore on /resume, `enabled` config read. Dropped: `live` display mode, `/config:metrics` command + saveConfig, neuralwatt billing (~80 lines), i18n dependency (strings hardcoded English per user), stale SKILL.md entry. 37/37 vitest tests (adapted from the originals), strict flags + biome + knip clean, verified in real pi 1.9.0 — headless json run stays clean (one persisted `tps` entry, zero notices) and a tmux-captured real TUI shows the `[metrics]` summary line with the smart date prefix and since-load accumulation (see `docs/ai-context/handovers/pi-extension-metrics/20261216-pi-extension-metrics-migration.md`)
- [ ] after each package migrates and reaches parity, remove its old entry from `~/.pi/agent/settings.json` and point to the workspace path (bash-guard parity is reached; the settings switch is still pending, so real sessions still load `../../projects/pi-extension-bash-guard`; same pending switch now applies to doubao-translate, currently `../../projects/pi-extension-doubao-translate`)

### Batch 6 — kitmux (whole repo, not a pi extension; 2026-12-19)
- [x] migrated the standalone `~/Projects/pi-kitmux` repo into top-level `kitmux/` — whole repo: tmux.conf trio, the 6 `tmux-*.py` helpers, `switch-pi-agent.py`, `kitty-tab-sync.ts`, `scripts/` (deploy, tssh-vps, vscode listener + plist), `dotfiles/`, `tests/`, `migrate/restore.sh`, README. Fresh copy (no history merge); old repo stays as archive, last snapshot commit a99b000. Not an npm package — no package.json, self-contained `uv` tooling, `kitmux/scripts/check.sh` runs it; outside the pnpm workspace globs on purpose.
- [x] `pi-kitmux` → `pi-kit` renames in the same pass: `~/.config/pi-kit/secrets.env`, launchd label `com.pi-kit.vscode-open-listener` (+ /tmp log name), oh-my-zsh link `pi-kit.zsh`, tmux.conf `@pi_loc`/`@pi_repo` doc examples, tssh-vps daemon marker, test fixtures, README. `restore.sh` derives the repo root from its own script location (clone is a manual prerequisite, per its header) and calls `kitmux/scripts/deploy.sh`; the dead `REPO_URL` line was deleted; `uv.lock` regenerated with `uv lock`. Handovers preserved under `docs/ai-context/handovers/kitmux/` (historical, left unrenamed).
- [x] verification: Python suite 137 tests — 136 pass; the one failure (`test_vscode_open_listener` expects `open`, the code ships the `code` binary) is byte-identical pre-existing in the old repo. `test_title_resend.mjs` fails identically in both repos (needs a live tmux server). `deploy.sh` is fully `$root`-relative, so it works from `kitmux/` unchanged.
- [ ] cutover on deployed machines (Mac + VPS): re-run `kitmux/scripts/deploy.sh`, move `~/.config/pi-kitmux/secrets.env` → `~/.config/pi-kit/`, reload tmux; then archive/delete the old `pi-kitmux` repo.

### Documentation follow-up (agreed 2026-12-16)

- Keep current guidance in package READMEs and existing handovers; preserve original historical docs under `docs/ai-context/archive/<plugin>/` with an index that links to current guidance and marks outdated rules.
- Do not migrate watchdog learning materials (`.repo-tutor` notes, diagrams, or generator scripts). Keep its existing docs and fix broken links.
- [x] Archive the 11 original docs from run-limit (4), commit-guard (1), qmd-index (1), and doubao-translate (5); keep original filenames and content. Indexes: [run-limit](ai-context/archive/run-limit/INDEX.md), [commit-guard](ai-context/archive/commit-guard/INDEX.md), [qmd-index](ai-context/archive/qmd-index/INDEX.md), [doubao-translate](ai-context/archive/doubao-translate/INDEX.md).
- [x] Add the missing current rules to run-limit and doubao-translate docs.
- [x] Preserve 5 original metrics files (English/Chinese READMEs, changelog, backed-up skill, and config example) in the [metrics archive](ai-context/archive/metrics/INDEX.md); add the duplicate `pi-tps` warning and metric definitions to its current README. Keep the deliberate feature trim.
- User override for this documentation follow-up: complete all remaining work in one pass without waiting for commits. No commits or settings/index changes are part of this task; the normal code-migration batch plan above is unchanged.

### Validation Gate (blocks contracts publishing)
- [ ] experiment: a raw-TS package that `import type`s contracts installs standalone and loads in pi → contracts publishes only after this passes

## 6. Explicit Non-Goals
- no package merges (Q3)
- no auto-enable heuristics for watchdog (truncation handled by human judgment)
- no nudges pushed into pi-retry's retry channel
- `/kit` never writes settings files
- no static plugin→plugin imports (industry anti-pattern; breaks graceful absence) — cross-plugin policy lives in each plugin's own boundary handler, plus the watchdog's cap
