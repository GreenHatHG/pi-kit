---
created_at: 2026-12-12
updated_at: 2026-12-12
topic: biome-2x-config-and-type-aware-lint
status: resolved
affected_modules: [packages/watchdog/biome.json, packages/watchdog/src, root]
tags: [biome, lint, vcs-useIgnoreFile, schema-version, noFloatingPromises, noMisusedPromises, types-domain, markdown-exclusion]
---

# Biome 2.6 Config: Startup Crash Fix + Type-Aware Lint Rules

## 1. Context & Problem
`biome lint` / `biome check` in packages/watchdog exited with code 1 before checking any file. Two config errors: a `$schema` version mismatch (2.5.14 config vs 2.6.7 CLI) and `vcs.useIgnoreFile: true` failing with `internalError/fs: Biome couldn't find an ignore file` because biome looked for `.gitignore` in the package folder, not the workspace root. After fixing that, we also enabled Biome 2.x type-aware rules (promise handling) without adding ESLint.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)
- **Attempt**: Run `biome lint /tmp/probe.ts --config-path=.` to test a rule.
  - **Failure Reason**: Biome crashed with `internalError/fs ... path is expected to be under the root` (rust panic in gitignore.rs). Probe files MUST live inside the project (e.g. `src/__probe__.ts`), then be deleted.
- **Attempt**: Run biome from the repo root with `--config-path=packages/watchdog/biome.json` to check root-relative paths.
  - **Failure Reason**: `vcs.root: "../.."` resolves relative to the invocation CWD, not the config file. From the repo root it became `$HOME` → "couldn't find an ignore file" crash. Root-relative paths and the package config only work together when biome runs from the package dir.
- **Attempt**: Let biome format all markdown (README, docs/human/*.md).
  - **Failure Reason**: Pure whitespace churn (535 lines in one file) on handwritten Chinese docs; pollutes git blame and blows commit-size limits. Excluded `**/*.md` instead.
- **Attempt**: Trust a whole-repo `biome check` exit 0 as proof that type-aware rules are active.
  - **Failure Reason**: A clean pass could mean the rules are silently off. Always prove rules fire with an in-src probe file (floating promise, async callback misuse), then delete the probe.

## 3. Decision & Verified Solution
- **Chosen Approach**: Fix the config in place; enable `noFloatingPromises` + `noMisusedPromises` via `domains: { types: "recommended" }` and explicit nursery rule entries. Keep ESLint out — Biome's inference covers the promise rules; `tsc --noEmit` covers the rest.
- **Key Changes**: `packages/watchdog/biome.json` — schema pinned to installed CLI version; `vcs.root: "../.."`; `files.includes: ["**", "!**/*.md"]`; linter domains + nursery rules.
- **Minimal Code / Command Reference**:
  ```json
  {
    "$schema": "https://biomejs.dev/schemas/2.6.7/schema.json",
    "vcs": { "enabled": true, "clientKind": "git", "useIgnoreFile": true, "root": "../.." },
    "files": { "includes": ["**", "!**/*.md"] },
    "linter": {
      "enabled": true,
      "domains": { "types": "recommended" },
      "rules": { "nursery": { "noFloatingPromises": "error", "noMisusedPromises": "error" } }
    }
  }
  ```
  Probe check (then delete the probe file): `node_modules/.bin/biome lint src/__probe__.ts`

## 4. Hard Constraints for Future AI
- ALWAYS run biome from `packages/watchdog/` (the biome.json dir); NEVER from the repo root with `--config-path`.
- ALWAYS bump `$schema` to match the installed biome CLI version before debugging any other lint error.
- NEVER re-enable markdown formatting in this repo (churn guard); the `!**/*.md` exclusion is intentional.
- After enabling any lint rule set, ALWAYS verify with an in-project probe that the rule actually fires.
