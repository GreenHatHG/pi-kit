---
created_at: 2026-12-12
updated_at: 2026-12-12
topic: tsconfig-strict-flags-migration
status: resolved
affected_modules: [packages/watchdog/tsconfig.json, packages/watchdog/src]
tags: [typescript, tsconfig, noUncheckedIndexedAccess, exactOptionalPropertyTypes, noImplicitReturns, noFallthroughCasesInSwitch]
---

# tsconfig Strict Flags: exactOptionalPropertyTypes + noUncheckedIndexedAccess Migration

## 1. Context & Problem
`strict: true` is not the finish line. We enabled five extra flags in packages/watchdog: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `noImplicitReturns`. Two of them surfaced ~9 real type errors that needed a migration pattern.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)
- **Attempt**: Keep `prop?: T` and assign `undefined` into it (e.g. `reply: someString | undefined` into `reply?: string`).
  - **Failure Reason**: With `exactOptionalPropertyTypes: true`, TS errors `TS2412/TS2375: Type 'string | undefined' is not assignable to type 'string'`. Optional `?:` no longer accepts an explicit `undefined` value.
- **Attempt**: Add the `| undefined` annotation everywhere blindly, including types imported across modules.
  - **Failure Reason**: Over-application can un-export or loosen types other files need. One type (`PendingProactiveStop`) IS imported cross-module — un-exporting it broke `tsc` (`TS2724: no exported member`). Only un-export types that nothing imports (verify with knip + grep first).
- **Attempt**: Silence `tokens[i]` possibly-undefined with `!` (non-null assertion).
  - **Failure Reason**: `noNonNullAssertion` is a lint error in src/. Use a runtime guard instead.

## 3. Decision & Verified Solution
- **Chosen Approach**: Declare explicit-undefined intent at the type level (`prop?: T | undefined`) for every optional property that the code assigns a possibly-undefined value into. For indexed access, add a loop guard. Keep behavior identical — verified with a 16-input byte-for-byte diff of `parseConfig` (HEAD vs migrated).
- **Key Changes**: `packages/watchdog/tsconfig.json` (+5 flags); `src/config.ts`, `src/state.ts`, `src/constants.ts`, `src/decision-card.ts` (interface props `?: T | undefined`).
- **Minimal Code / Command Reference**:
  ```ts
  // exactOptionalPropertyTypes pattern: allow explicit undefined assignment
  interface DecisionCardData {
    reply?: string | undefined;   // was: reply?: string
    decision?: "done" | "wait_user" | undefined;
  }
  // noUncheckedIndexedAccess pattern: guard the loop variable
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) break; // unreachable in practice (split never yields undefined) but satisfies the flag
  }
  ```
  ```jsonc
  // tsconfig.json compilerOptions additions
  "noUncheckedIndexedAccess": true, "exactOptionalPropertyTypes": true,
  "noFallthroughCasesInSwitch": true, "noImplicitOverride": true, "noImplicitReturns": true
  ```

## 4. Hard Constraints for Future AI
- When adding a new optional property that receives a possibly-undefined value, ALWAYS declare it `prop?: T | undefined` from the start.
- NEVER use `!` non-null assertions in packages/watchdog/src (lint forbids; use guards or narrowing).
- Before un-exporting any type, ALWAYS grep src/ + tests/ + index.ts for importers; tsc does not warn on un-exported-but-unused, but it fails on broken imports.
- Do not enable these flags in other packages blindly — expect ~1 type fix per interface with optional props.
