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
2. **Graceful absence.** With watchdog disabled, goal-mode and tmux-subagent completion paths must keep working unchanged. Under the v2 bus design their `watchdog:check` / `watchdog:stopped` handlers simply never fire; under v3 each plugin self-gates at `agent_before_settle` and absence = no handler registered.
3. **Contracts are a behavior document.** v2 planned the `event.answer` fill semantics in `packages/contracts/src/events.ts` — SUPERSEDED by v3 (see `docs/ai-context/handovers/watchdog/20261120-watchdog-cross-plugin-coordination-redesign.md`): contracts now type the `agent_before_settle` result shape (`{ entries, continue }`, entries always spread from `e.entries`) instead of bus-event answer slots.
4. **No zero-dependency promises yet.** Packages ship raw TypeScript (`main: index.ts`) loaded directly by pi. `import type` should be erased by the loader, but contracts stays workspace-internal until a standalone install-and-load experiment passes.
5. **Truncation is human judgment.** pi-retry handles all retryable errors; watchdog is flipped on manually when the user perceives upstream truncation ("returns normally but cut short"). No auto-enable heuristics.
6. **Settings model unchanged.** Persistence uses `pi config` / `settings.json` / project `.pi/settings.json`. Runtime `/kit` toggles never write settings.

## Watchdog target shape (Batch 2)

- **core**: dumb timer, fires the idle event only.
- **policy**: interactive nudge card / tmux `PI_WATCHDOG_ON_STOP` exit-file. v3.1: the countdown + global continuation cap live in the `agent_before_settle` handler (registered last); no revival send on `agent_settled`.
- **enabler**: `/watchdog on` command + env var. Manual flipping is the intended UX.
- v3 deletes: the `check()` hook other extensions answer, the bus-event broadcasts, the `event.answer` slot.

## Migration

See `migration-plan.md` for the settled decisions (Q1–Q7) and the batch plan. One package per batch, stop for review and commit after each.

> **v3 update (2026-12-04):** coordination moves from watchdog bus events to pi ≥0.87.0's actionable `agent_before_settle` boundary (plugins return `{ entries, continue }`; the false "done" never reaches settle). Prerequisite: upgrade pi 0.85.x → 0.87.1. The bus events (`watchdog:check`/`:state`/`:stopped`) and the `event.answer` slot are scheduled for deletion once all consumers migrate. Details and source-verified semantics: the v3 handover doc above.
