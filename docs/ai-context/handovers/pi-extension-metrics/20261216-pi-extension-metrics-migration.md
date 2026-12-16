---
created_at: 2026-12-16
updated_at: 2026-12-16
topic: pi-extension-metrics-migration
status: resolved
affected_modules: [packages/pi-extension-metrics, docs/migration-plan.md]
tags: [pi-metrics, migration, batch-5, trimmed-migration, on-stop, strict-flags, knip, biome, real-pi, tui-mode, tmux-capture]
---

# pi-metrics migration into pi-kit: trimmed scope, checks, real-pi proof

## 1. Context & Problem

Batch 5+ of `docs/migration-plan.md`, last observability package: re-home
`~/Projects/maplezzk-pi-extensions/packages/pi-metrics` into `packages/pi-extension-metrics`.
Unlike the earlier migrations (behavior unchanged), the user asked for a **trimmed** migration:
"只迁移用到的那部分代码" (only the used code), no multi-language, no commit handling.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt**: port `clearState()` into the `session_tree` handler.
  - **Failure Reason**: it also zeroed `sessionElapsedMs`, so "since load" reset on every branch
    switch. The original `session_tree` handler only swaps the accumulator; `sessionElapsedMs`
    survives branch switches and only `session_start` resets it. Caught by the migrated test.
- **Attempt**: keep `noticeBodyColor(): string` and pass it to `theme.fg()`.
  - **Failure Reason**: pi's entry-renderer theme types `fg(color: ThemeColor, ...)`; a `string`
    return type breaks it under strict tsc. Return the literal union
    `"warning" | "error" | "customMessageText"` instead.
- **Attempt**: declare test fake arrays as `{ level?: string }` under `exactOptionalPropertyTypes`.
  - **Failure Reason**: pushing an explicitly-`undefined` value needs the prop declared
    `string | undefined` (same TS2412 family as the tool-token-est migration).
- **Gotcha**: `Box.render()` calls `theme.bg()` once per painted line, not once per box — the
  notice test must assert "every call uses customMessageBg", not an exact one-element array.
- **Gotcha**: `streamMs!` non-null assertions are lint errors in src under this biome config;
  the `primary` condition already proves `streamMs !== null`, re-check it in the `if` instead.
- **Fact base for the trim (verify before undoing any drop)**: no
  `~/.pi/agent/extensions/pi-metrics/config.json` existed (defaults in force: enabled + on-stop);
  no neuralwatt extension loaded; nothing consumed `tps:telemetry` events; all
  `pi-extensions-notice` entries in recent sessions were tagged `metrics` (only this package used
  the shared renderer here); `pi.skills` pointed at a nonexistent `SKILL.md`.

## 3. Decision & Verified Solution

- **Chosen Approach**: trimmed migration — keep only the `on-stop` path the user actually runs.
- **Kept**: spinner run clock (`turn-elapsed.ts` tracker + tick), per-turn telemetry into `tps`
  session entries, on-stop one-line summary at `agent_settled` (`tps.ts` + `run-summary.ts`),
  restore-on-resume/branch-switch (including the legacy `data.message` entry fallback), slim
  local notice renderer, `enabled` config read (`config.ts`, unknown fields ignored).
- **Dropped**: `live` display mode (incl. `shouldReportTotalRun`), `/config:metrics` command +
  menu + `saveConfig`, neuralwatt energy billing (event listener, `findEnergyCostFromSession`,
  `applyLateBilledCost`, `SummaryState` late-resend machinery, accumulator `replaceBilledCost`),
  the `pi-extensions-i18n` dependency, `formatStamp` (only tests used it), all barrel re-exports.
- **Key constraint**: the notice entry type MUST stay `pi-extensions-notice` — old sessions
  persist notices under that name and /resume only re-renders them if the migrated renderer
  registers the same string. Same reason `NOTICE_TAG` stays `metrics`.
- **Strings**: hardcoded English (user decision); the smart-date prefix / `since load` / stall
  formats are byte-identical to the old en-US catalog.
- **Single settlement owner**: `tps.ts` settles the shared tracker at `agent_settled` so the
  summary duration is exactly what the spinner showed; `turn-elapsed.ts` never settles.

### Checks (all green, 2026-12-16)

```bash
cd packages/pi-extension-metrics && pnpm typecheck && pnpm check:biome && pnpm test   # 37/37
cd ../.. && pnpm knip                                                                # silent
```

### Real-pi 1.9.0 proof (2026-12-16)

- Headless (`--mode json --no-extensions -e <workspace>/src/index.ts --no-context-files`):
  exit 0, empty stderr, exactly one persisted `tps` entry with real telemetry, zero notices —
  the non-TUI gate works.
- Real TUI (tmux pane, interactive pi, same flags, two prompts): after each settle a colored
  `[metrics]` block renders, e.g.
  `[metrics] 2026-12-16 10:38:48 · ⏱ 3.8s · since load 3.8s · TPS 130.9 tok/s · TTFT 2.0s · in 1.7K · out 240 · $0.00/M`;
  the second run drops the date (same-day smart prefix) and since-load accumulates (8.5s).

## 4. Hard Constraints for Future AI

- NEVER change `NOTICE_ENTRY_TYPE` away from `pi-extensions-notice` or `NOTICE_TAG` away from
  `metrics`, or resumed old sessions lose their rendered notice blocks.
- NEVER re-add the `live` mode or config command without re-introducing their tests; the current
  test suite only covers the on-stop path.
- KEEP `@earendil-works/pi-tui` pinned to `^1.5.2` (matches what `pi-coding-agent` depends on).
- The `session_tree` handler must NOT reset `sessionElapsedMs` (branch switches keep since-load).
- NEVER trust a comment-only edit: diff the comment-stripped files before claiming "no behavior
  change" (inherited rule; this migration also changed code, so parity claims are void by design).
