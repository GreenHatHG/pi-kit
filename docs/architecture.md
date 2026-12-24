# pi-kit Architecture

## Layer map (documented, not enforced)

- **Resilience** (keep the stream alive): pi-retry, watchdog
- **Safety / discipline**: bash-guard, run-limit, commit-guard
- **Orchestration**: goal-mode, tmux-subagent
- **Observability**: pi-metrics, tool-token-est
- **Capability / environment**: qmd-index, doubao-translate, kitmux (migrated 2026-12-19, lives in top-level `kitmux/` — tmux config + helpers + dotfiles, not a pi extension package), session-manager, web-access, vcc, command-history, context-inspector, pi-models

No merges. Every package keeps its identity and stays independently installable; the workspace exists for the `contracts` wire-protocol package and shared tooling.

## Hard boundary rules

1. **Recovery first, watchdog second.** pi-retry owns connection errors, stream exhaustion, 400/413, and quota hard-stops, integrated with the host retry lifecycle. Pi emits `agent_end` once per internal retry attempt; watchdog reads the newest decision from each (`pi-watchdog/src/run-scan.ts:46`, `watchdog.ts:189-194`). This must be preserved.
   Composition (implemented 2026-12-18): pi-kit plugins share the settings.json `piKit` section (types in `packages/contracts/src/config.ts`); each plugin reads only its own subsection, so sections for uninstalled plugins are inert. `piKit.watchdog.onError: "nudge" | "stop"` decides what the watchdog does when the run's newest assistant row is a provider error and no boundary handler booked a continuation — `"nudge"` (default) keeps the standalone bounded rescue, `"stop"` leaves the error terminal for profiles where pi-retry is installed (nudging would restart a spent retry budget). A recovery plugin must load BEFORE the watchdog in `packages`; the watchdog yields on the generic boundary `event.continue` signal. Pending vs exhausted retries are indistinguishable at the boundary by design — both map to the same watchdog action under `"stop"`.
2. **Graceful absence.** With watchdog disabled, goal-mode and tmux-subagent completion paths must keep working unchanged. Plugins coordinate with the watchdog only through shared wire artifacts (contracts constants): public transcript message types read via `message_start`, and the one-way `watchdog:stopped` event with its `decision` payload. No state handshake, no registration-order dependency, no peer imports — a missing watchdog just means those signals never arrive, which is each plugin's normal no-watchdog path. The watchdog itself runs its boundary handler LAST and honors prior continuations (`event.continue` → no nudge on the booked turn).
3. **Contracts hold wire names, not behavior.** `packages/contracts/src/events.ts` owns the shared transcript message types (`pi-watchdog:*`), bus event names, and payload shapes; a string moves there only when a second package consumes it. Semantics (answer-slot fill, settle composition) stay documented with their owning package.
4. **No zero-dependency promises yet.** Packages ship raw TypeScript (`main: index.ts`) loaded directly by pi. The contracts standalone install-and-load experiment passed on pi 1.9.0 (value + type imports through a node_modules symlink), so cross-package contracts imports are safe; contracts itself stays workspace-internal.
5. **Truncation is human judgment, qualified (2026-12-18).** pi-retry handles retryable errors, explicit `stopReason: "length"` continuations, and one recovery nudge for empty/thinking-only normal stops. What remains for watchdog is a nonempty normal stop that ends before the task is done — the user flips the watchdog on manually when they perceive that. No auto-enable heuristics.
6. **Settings model unchanged.** Persistence uses `pi config` / `settings.json`. Runtime `/kit` toggles never write settings. Plugin configuration is unified (2026-12-18) in the shared `piKit` settings section (reader: `packages/kit-config`, types: `contracts/src/config.ts`): each plugin reads only `piKit.<plugin>` from the GLOBAL settings.json (2026-12-24: project-level `piKit` overrides are deliberately not read — the file is the single channel reads and writes both use), and per-package env-var/JSON config channels were deleted in favor of it — the survivors are the watchdog manual/tmux chain (Q4), test seams (`FAKE_*`), and external env (`ENCLAVE_SANDBOX`, `PI_CODING_AGENT_DIR`, ...). Pane handoffs stay CLI flags (`--pi-kit-*`), never env.

## Watchdog target shape (Batch 2)

- **core**: dumb timer, fires the idle event only.
- **policy**: interactive nudge card / tmux `PI_WATCHDOG_ON_STOP` exit-file. v3.1: the countdown + global continuation cap live in the `agent_before_settle` handler (registered last); no revival send on `agent_settled`.
- **enabler**: `/watchdog on` command + env var. Manual flipping is the intended UX.
- v3 deletes: the `check()` hook other extensions answer, the bus-event broadcasts, the `event.answer` slot.

## Migration

See `migration-plan.md` for the settled decisions (Q1–Q7) and the batch plan. One package per batch, stop for review and commit after each.

> **v3 update (2026-12-04):** coordination moves from watchdog bus events to pi ≥0.87.0's actionable `agent_before_settle` boundary (plugins return `{ entries, continue }`; the false "done" never reaches settle). Prerequisite: upgrade pi 0.85.x → 0.87.1. The bus events (`watchdog:check`/`:state`/`:stopped`) and the `event.answer` slot are scheduled for deletion once all consumers migrate. Details and source-verified semantics: the v3 handover doc above.
