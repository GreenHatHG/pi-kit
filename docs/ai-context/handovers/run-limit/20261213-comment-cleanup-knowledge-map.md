---
created_at: 2026-12-13
updated_at: 2026-12-13
topic: run-limit-comment-policy-migration
status: resolved
affected_modules: [packages/run-limit]
tags: [run-limit, comments, landmines, typescript, biome, knip, design-intent]
---

# Run-limit Comment Cleanup: Design Knowledge and Code Checks

## 1. Context & Problem

`packages/run-limit` kept long design discussions inline after migration. The cleanup follows the watchdog policy: production comments stay only for races, third-party quirks, silent-failure risks, and measured thresholds. Tests keep their fixture and regression notes. This file preserves the design intent removed from source comments.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt**: remove every production comment as restatement.
  - **Failure Reason**: this loses non-obvious traps: post-abort steer delivery, watchdog freeze accounting, delegation waits, and corpus-calibrated thresholds. Those comments stay short and sit on the exact risky line.
- **Attempt**: enable the watchdog strict TypeScript flags without source changes.
  - **Failure Reason**: `noUncheckedIndexedAccess` flagged `tokens[i]`; `exactOptionalPropertyTypes` rejected assigning `undefined` to `message?: string`. Use an index guard and `message?: string | undefined`, matching the watchdog migration.
- **Attempt**: keep every export public by default.
  - **Failure Reason**: knip found unused `DEFAULT_CONFIG`, `ParsedConfig`, `Handler`, and `SessionEntry`. They are internal now; no runtime code was deleted.

## 3. Decision & Verified Solution

- **Chosen Approach**: keep only landmine comments in `src/`; preserve fixture reasons in `tests/`. Enable the same five strict TypeScript flags and Biome type-aware promise rules used by watchdog. Require `pnpm knip` to report zero findings.
- **Key Changes**: `src/index.ts`, `src/config.ts`, `src/loopdetect.ts`, and `src/toolloop.ts` lost restating headers and field comments. `tsconfig.json` enables stricter checks. `biome.json` enables `noFloatingPromises` and `noMisusedPromises`. Internal-only exports are private.

### Kept in code (real landmines)

- **Work accounting**: TTFT does not count; long dead-stream gaps void pending time; pending time never fires the fuse; open tools count so hung tools can trip it.
- **Abort delivery**: `ctx.abort()` is fire-and-forget. Sending before `agent_settled` strands the steer in the aborted run; delivery after settle with `triggerTurn` starts a fresh run.
- **Delegation**: delegate wall time belongs to the delegate. The real wait often happens later in plain bash as `tmux -L pi-sub wait-for`; a 24m29s wait caused a false overrun.
- **Watchdog coordination**: nudge freezes work accounting; terminal custom markers resume it. An open tool commits only its pre-freeze span. `watchdog_decide` and `stop_watchdog` repeat by design and stay allowlisted.
- **Loop detection**: parallel duplicates in one assistant round are one decision. Changed output or error state is progress. Identical results >=4 and identical errors >=3 were true loops in the measured corpus; thinking repeats have healthy p99 = 3 and true loops at >=6.
- **Pi/runtime behavior**: stale contexts and no-UI setups can throw; automated messages must not reset the exchange; raw-word counting must happen before normalization removes spaces.

### Migrated knowledge (removed from inline comment walls)

- **Exchange model**: one real user message starts an exchange; automated runs and steers stay in the same exchange. The fuse fires at most twice. Thinking-loop and tool-loop breakers have independent once-per-exchange latches.
- **Time model**: confirmed work is settled stream spans plus exact tool spans. A later delta or stream end confirms pending stream time. Idle, TTFT, dead network waits, delegation, and watchdog check turns do not count.
- **Delivery model**: every breaker aborts first, queues a custom steer, and delivers it from `agent_settled`. A persisted custom message alone is not proof of recovery; a later assistant response is required.
- **Detector design**: tool identity includes tool name, canonical args, result hash, error flag, and assistant round. Thinking detection splits sentences, normalizes case/punctuation/space, filters short/key-value chunks, supports CJK, and bounds carry/sample memory.
- **Configuration**: `PI_RUN_LIMIT` is strict key=value input. `maxrun`, `maxrep`, and `maxcall` accept zero as off; `message` takes the rest of the line; malformed values produce a visible error and disable the fuse.
- User-facing behavior and examples remain in `packages/run-limit/README.md`. Original incident details and timing research are preserved in the [historical archive](../../archive/run-limit/INDEX.md); old rules there do not replace current guidance.

### Minimal Code / Command Reference

```bash
pnpm --dir packages/run-limit test
pnpm --dir packages/run-limit typecheck
pnpm --dir packages/run-limit check:biome
pnpm knip
```

Biome rule probes must live under `src/` and be deleted afterward. A bare `task()` probes `noFloatingPromises`; an async `forEach` callback and `if (Promise.resolve())` probe `noMisusedPromises`.

## 4. Hard Constraints for Future AI

- NEVER re-add comments that restate code; use this file and the README for design intent.
- NEVER send a breaker steer before the aborted run settles.
- NEVER count watchdog checks or delegation waits as task work; freeze watchdog time instead of resetting it.
- NEVER lower loop thresholds without fresh corpus evidence; args-only matching false-fires when output changes.
- ALWAYS run tests, TypeScript, Biome, and knip after cleanup; type-aware lint rules need a real probe before trusting a clean pass.
