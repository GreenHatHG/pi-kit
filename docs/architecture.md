# pi-kit Architecture

## Layer map (documented, not enforced)

- **Resilience** (keep the stream alive): pi-retry, watchdog
- **Safety / discipline**: bash-guard, run-limit, commit-guard
- **Orchestration**: goal-mode, tmux-subagent
- **Observability**: pi-metrics, tool-token-est
- **Capability / environment**: qmd-index, doubao-translate, kitmux, session-manager, web-access, vcc, command-history, context-inspector, pi-models

No merges. Every package keeps its identity and stays independently installable; the workspace exists for the types-only `contracts` package and shared tooling.

## Hard boundary rules

1. **No nudge while a retry is pending.** pi-retry owns connection errors, stream exhaustion, 400/413, and quota hard-stops, integrated with the host retry lifecycle. Pi emits `agent_end` once per internal retry attempt; watchdog reads the newest decision from each (`pi-watchdog/src/run-scan.ts:46`, `watchdog.ts:189-194`). This must be preserved.
2. **Graceful absence.** With watchdog disabled, goal-mode and tmux-subagent completion paths must keep working unchanged. Their `watchdog:check` / `watchdog:stopped` handlers simply never fire.
3. **Contracts are a behavior document.** The verified `event.answer` fill semantics and the failure meaning of `watchdog:stopped` live in `packages/contracts/src/events.ts`. Existing event names are kept; renames wait until a compat layer exists.
4. **No zero-dependency promises yet.** Packages ship raw TypeScript (`main: index.ts`) loaded directly by pi. `import type` should be erased by the loader, but contracts stays workspace-internal until a standalone install-and-load experiment passes.
5. **Truncation is human judgment.** pi-retry handles all retryable errors; watchdog is flipped on manually when the user perceives upstream truncation ("returns normally but cut short"). No auto-enable heuristics.
6. **Settings model unchanged.** Persistence uses `pi config` / `settings.json` / project `.pi/settings.json`. Runtime `/kit` toggles never write settings.

## Watchdog target shape (Batch 2)

- **core**: dumb timer, fires the idle event only.
- **policy**: interactive nudge card / tmux `PI_WATCHDOG_ON_STOP` exit-file / the `check()` hook other extensions answer.
- **enabler**: `/watchdog on` command + env var. Manual flipping is the intended UX.

## Migration

See `migration-plan.md` for the settled decisions (Q1–Q7) and the batch plan. One package per batch, stop for review and commit after each.
