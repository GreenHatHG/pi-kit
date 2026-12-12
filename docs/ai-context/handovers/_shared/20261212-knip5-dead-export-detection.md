---
created_at: 2026-12-12
updated_at: 2026-12-12
topic: knip5-dead-export-detection
status: resolved
affected_modules: [package.json, packages/watchdog/src, packages/watchdog/tests/helpers]
tags: [knip, dead-code, unused-exports, ts-prune, version-skew, pnpm]
---

# knip@5 for Dead-Export Detection: Pinning + Version Skew

## 1. Context & Problem
Biome only catches file-local unused code. Project-wide dead exports (exported symbols no other module imports) need a graph tool. Community standard is knip (ts-prune is archived and points to knip). We adopted knip pinned to ^5.88.1 because its findings are the reference set the repo was cleaned against.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)
- **Attempt**: Use unpinned `pnpm dlx knip` (resolved to 6.55.0) as the check.
  - **Failure Reason**: Version skew — knip 6 reported ZERO findings on the same tree where knip 5.88.1 reported 6 "unused exported types". Different majors use different defaults; an unpinned check is not reproducible. Only trust findings from the pinned version installed in the repo.
- **Attempt**: Un-export every symbol knip lists, mechanically.
  - **Failure Reason**: knip's list was produced from a snapshot; cross-module imports must still be verified. In the same cleanup, `PendingProactiveStop` was NOT in knip's findings but was wrongly un-exported by hand — `tsc` failed with `TS2724`. Always re-run typecheck after every un-export batch.
- **Attempt**: Delete every "unused" symbol.
  - **Failure Reason**: Most findings were exported-but-internally-used (helper functions like `fg`, `openDecisionWindow`, `lastAssistantText`). The fix is removing only the `export` keyword, NOT deleting the function. One symbol (`settledMessages`) was truly dead (caller removed in an earlier refactor) and was deleted — knip alone does not tell you which case you have; grep for internal use first.

## 3. Decision & Verified Solution
- **Chosen Approach**: knip@^5.88.1 as root devDependency + `pnpm knip` script. Zero findings is the required state. Auto-detection (pnpm-workspace.yaml) works with no knip config file.
- **Key Changes**: `package.json` (devDep + script); un-exported 6 internal-only types (`ParsedConfig`, `ModePolicy`, `DecisionWindow`, `WatchdogState`, `WatchdogPhase`, `Handler`), un-exported 6 internal-only functions/constants, deleted dead `settledMessages` from `src/run-scan.ts`.
- **Minimal Code / Command Reference**:
  ```bash
  pnpm knip          # must print nothing and exit 0
  # triage a finding:
  grep -rn "SymbolName" src/ tests/ index.ts   # internal-only → remove `export` keyword
  # zero hits anywhere → dead code, delete it
  ```

## 4. Hard Constraints for Future AI
- ALWAYS run the repo's pinned knip (`pnpm knip`), NEVER `pnpm dlx knip` (unpinned major can silently report zero).
- Before deleting a knip-reported symbol, ALWAYS grep for internal same-file use: internal use → drop `export` only; no use at all → delete.
- ALWAYS run `pnpm typecheck` after un-exporting anything.
- If knip is upgraded to 6.x, re-triage from scratch: the finding set differs between majors.
