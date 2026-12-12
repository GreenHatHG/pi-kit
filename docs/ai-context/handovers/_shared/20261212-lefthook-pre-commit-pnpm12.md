---
created_at: 2026-12-12
updated_at: 2026-12-12
topic: lefthook-pre-commit-pnpm12
status: resolved
affected_modules: [lefthook.yml, package.json, pnpm-workspace.yaml, packages/watchdog]
tags: [lefthook, pre-commit, biome, stage_fixed, pnpm-12, allowBuilds, git-hooks]
---

# Lefthook Pre-Commit Hook (biome --staged) + pnpm 12 Build Approvals

## 1. Context & Problem
Add a fast pre-commit hook that lint+formats staged files, in a pnpm workspace where biome.json and the biome binary live in `packages/watchdog`, not the repo root. Also: pnpm 12 refuses installs while any dependency's build script is unapproved.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)
- **Attempt**: Classic pattern `biome check --write {staged_files}` from the repo root.
  - **Failure Reason**: lefthook expands `{staged_files}` as repo-root-relative paths; biome's config (vcs root, ignore file) only resolves correctly when biome runs from the package dir. Also no root biome.json exists, so a root run would use default formatting (lineWidth 80) — churn and conflict with the package config.
- **Attempt**: `pnpm --dir packages/watchdog exec biome ... {staged_files}`.
  - **Failure Reason**: `--dir` changes the process cwd; repo-root-relative file paths no longer resolve.
- **Attempt**: Put build approvals (`onlyBuiltDependencies`) in root `package.json` under `pnpm:`.
  - **Failure Reason**: pnpm 12 wants `allowBuilds:` in `pnpm-workspace.yaml` (it even auto-inserts literal placeholder text "set this to true or false" there on install). The package.json block is not the v12 mechanism.
- **Attempt**: Assume lefthook's postinstall installed the hooks.
  - **Failure Reason**: pnpm 12 skips lefthook's postinstall unless approved. Hook files only appeared after an explicit `pnpm exec lefthook install` (wired as the root `prepare` script).

## 3. Decision & Verified Solution
- **Chosen Approach**: lefthook command runs with `root: "packages/watchdog"` and lets BIOME discover staged files itself via `--staged` (no path translation needed). `stage_fixed: true` re-stages biome's fixes so the commit contains the formatted content. Build approvals in `pnpm-workspace.yaml`.
- **Key Changes**: `lefthook.yml` (new), root `package.json` (devDeps lefthook/knip/biome; `prepare` script), `pnpm-workspace.yaml` (`allowBuilds`).
- **Minimal Code / Command Reference**:
  ```yaml
  # lefthook.yml
  pre-commit:
    commands:
      biome:
        root: "packages/watchdog"
        run: pnpm exec biome check --write --staged
        stage_fixed: true
  ```
  ```yaml
  # pnpm-workspace.yaml — pnpm 12 build approvals
  packages:
    - "packages/*"
  allowBuilds:
    '@google/genai': false   # transitive dep; build not needed
    lefthook: true
    protobufjs: false
  ```
  End-to-end test: stage a badly formatted .ts file, `git commit` — the committed blob must contain the FIXED content (`git show HEAD:<file>`), then undo the test commit with `--soft`.

## 4. Hard Constraints for Future AI
- NEVER pass `{staged_files}` to a biome run rooted in a sub-package; use biome's own `--staged` with lefthook `root:`.
- ALWAYS undo test commits with `git reset --soft HEAD~1 && git restore --staged <file> && rm <file>` — NEVER `git reset --hard` (see the data-loss handover).
- In pnpm 12, ALWAYS declare build approvals in `pnpm-workspace.yaml` `allowBuilds`, not package.json.
- A hook is advisory; tests/CI remain the authoritative gate. Keep the hook under ~2s (biome only).
- With no staged files, lefthook skips the biome job (biome `--staged` with empty index exits 1 — lefthook's skip avoids this).
