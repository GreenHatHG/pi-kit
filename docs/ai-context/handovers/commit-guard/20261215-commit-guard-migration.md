---
created_at: 2026-12-15
updated_at: 2026-12-15
topic: commit-guard-migration
status: resolved
affected_modules: [packages/commit-guard, docs/migration-plan.md]
tags: [commit-guard, migration, batch-5, strict-flags, knip, biome, real-pi, headless-notify, rpc-mode]
---

# commit-guard migration into pi-kit: checks, comment pass, real-pi proof

## 1. Context & Problem

Batch 5+ of `docs/migration-plan.md`: re-home `~/Projects/pi-commit-guard` into
`packages/commit-guard`, behavior unchanged (4 src modules / ~430 lines, 2 test files / 22 tests).
Same three steps the watchdog and tmux-subagent migrations used: strict-flag + lint + knip cleanup,
landmines-only comment pass, then a real pi 1.9.0 run. User instruction: no commit bookkeeping.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt**: copy the old package's `biome.json` as-is.
  - **Failure Reason**: it pins schema 2.5.14 (CLI resolves 2.6.7), and `vcs.useIgnoreFile` has no
    `root: "../.."`, so biome errors "couldn't find an ignore file" (the package dir has no
    `.gitignore`). Fix: copy `packages/bash-guard/biome.json` (2.6.7 + root "../.." + `!**/*.md` +
    type-aware lint rules).
- **Attempt**: verify the extension through `pi -p` stdout (text mode).
  - **Failure Reason**: not needed here — commit-guard does not terminate turns — but json/rpc are
    still the only observable modes for entry streams. Use `--mode json` and grep.
- **Attempt**: observe `ctx.ui.notify` in `--mode json`.
  - **Failure Reason**: in every headless mode (`-p` text/json), pi swaps in a no-op UI context
    (`dist/core/extensions/runner.js:136`, `noOpUIContext.notify: () => {}`). Notifies are
    unobservable there — for the OLD copy too, so it is NOT a migration regression.
- **Attempt**: verify via `pi --mode rpc -p "<prompt>"`.
  - **Failure Reason**: rpc mode IGNORES `-p`; no agent run happens at all. The rpc process only
    loads extensions (session_start fires) and waits for JSON-RPC on stdin. What you can verify in
    rpc: `setWidget` / `notify` rendering at `session_start` and `session_shutdown` — the latter
    fired only because the tree was already dirty from a previous json run. The `agent_settled`
    notify leg is NOT verifiable headless; it is the same `measureNow` + `notify` path as the
    (verified) shutdown notify.
- **Gotcha**: macOS has no `timeout` command — plain `pi ... < /dev/null` with the tool's own
  timeout instead.
- **Gotcha**: `node --experimental-strip-types` loads `.ts` under a `"type": "commonjs"` root as
  CJS → "Unexpected token 'export'". Copy the module to a `.mts` file (and drop the `import type`
  line) to compare old vs new pure functions.

## 3. Decision & Verified Solution

### Kept in code (real landmines, one line each)

- `index.ts`: coach marker persistence is best-effort — worst case the coach text is re-injected
  after `/resume`; the level-transition gate (`newLevel === previous`) keeps the reminder to one
  line per transition, not per tool call; shutdown must never fail because of the guard.
- `measure.ts`: numstat `-\t-\t` = binary (1 file, 0 lines); rename syntax normalized to the
  post-arrow side; suffix globs anchor only non-empty head/tail (an empty head once matched every
  file); plain-name ignore is full-segment ("dist" matches `dist/x.js`, not `distx/y.js`).
- `config.ts`: malformed/wrong-typed fields fall back per-field to defaults.

### Migrated knowledge (now lives in this doc + README, removed from source)

- **Four hooks, zero blocking**: `before_agent_start` coach (once per session, persisted via
  `pi.appendEntry` custom marker so `/resume` does not re-inject) → `tool_result` reminder on
  edit/write/bash/powershell level transitions → `turn_end` widget (`·`/`⚠`/`✗` +
  dominant-resource fraction) → `agent_settled` + `session_shutdown` over-limit notify.
- **Why no hard gate** (settled 2026-11-10, all rejected by the user): blocking on dirty tree
  confuses "commit small" with "commit clean"; a mid-run gate kills the turn, parallel tool batches
  preflight against the pre-batch diff so one batch overshoots anyway, and an un-splittable lockfile
  deadlocks the gate; a "commit soon" nudge makes the model rush; skip entries (`/wip`, one-shot
  dialogs) were all rejected; a commit-time size gate is moot because commits are user-manual — no
  `git commit` interception, no commit tool. The counter-forces are the coach, the widget, and the
  end-of-run alert.
- **Measurement**: `git diff HEAD --numstat` (staged + unstaged) + `git ls-files --others
  --exclude-standard` + `wc -l` per untracked file; `ignorePaths` filtering; per-project config at
  `.pi/commit-guard.json`; warn zone = 60% of either limit; non-git dirs → the extension is silent.
- **Strict-flag fallout** (the only source changes beyond comments/imports): regex capture groups
  read via indexed access + explicit `undefined` guards (`noUncheckedIndexedAccess`);
  `split(/\s+/)[0] ?? ""` before `Number.parseInt` (empty string → NaN → 0 lines, same behavior as
  the old NaN path); dead `(config.maxLines ?? 400) as number` casts removed (`maxLines` is a
  required number, `??` was unreachable).
- **knip**: un-exported `CONFIG_FILENAME` (config-internal) and `GuardLevel` (measure-internal);
  both verified importer-free by grep before un-exporting; typecheck re-run after.

### Real-pi 1.9.0 proof (2026-12-15)

```bash
# temp repo with tight limits; only the migrated copy loads
cd /tmp/cg-load/repo   # git repo, .pi/commit-guard.json = {"maxFiles":1,"maxLines":10}
pi --no-extensions -e /Users/jooooody/Projects/pi-kit/packages/commit-guard/src/index.ts \
  --no-context-files --no-session --mode json \
  -p "write a.txt (20 lines of x), then b.txt (20 lines of y), then reply done" \
  > out.json 2>err.txt

grep -o '"customType":"[^"]*"' out.json | sort | uniq -c     # commit-guard-coach
grep -o '\[commit-guard\] [A-Za-z]* limit' out.json | sort | uniq -c

# UI legs (widget + notify) need --mode rpc; NOTE: rpc ignores -p, no agent run happens
pi --no-extensions -e .../index.ts --mode rpc -p "..." > rpc.out
grep -o '"method":"[^"]*"' rpc.out | sort | uniq -c          # setWidget + notify
```

Verified: loads with empty stderr and exit 0; coach text injected before the first run
(`commit-guard-coach` custom message + persisted marker entry); `[commit-guard] Over limit`
reminder appended to write-tool results (5 occurrences); widget rendered in rpc
(`✗ commit-guard: 41/10 lines +41/−0`); session_shutdown warning notify in rpc
(`Commit guard: session ended over limit — 3 files, +41/−0 (limit 1 files / 10 lines)`).
Coach text proven byte-identical old vs new (554 chars, node strip-types comparison).
`agent_settled` notify: not observable headless (pi no-op UI context, old copy identical);
identical code path to the verified shutdown notify.

### Checks to re-run after any cleanup

```bash
cd /Users/jooooody/Projects/pi-kit/packages/commit-guard
pnpm typecheck && pnpm check:biome && pnpm test      # 22/22 = the original vitest count
cd /Users/jooooody/Projects/pi-kit && pnpm knip      # pinned 5.88.1, must print nothing
```

## 4. Hard Constraints for Future AI

- NEVER block, terminate, or dialog mid-run in this extension; the agent always finishes its work,
  the user handles commits manually. NEVER intercept `git commit` or add a commit tool; no
  skip/escape-hatch commands.
- The system prompt coach text is load-bearing: any wording change is a behavior change and must be
  re-proven against the model's batch-splitting behavior.
- NEVER trust a comment-only edit: diff the comment-stripped files before claiming "no behavior
  change".
- NEVER expect notify/setWidget output in `-p` text or `--mode json` — pi swaps in a no-op UI
  context headless; use `--mode rpc` for UI legs (and remember rpc ignores `-p`).
- ALWAYS key fake exec responses by command+args (`wc -l f.ts` vs `git ls-files` collide otherwise).
- NEVER write `**/` inside JSDoc text (closes the comment early → esbuild parse error).
