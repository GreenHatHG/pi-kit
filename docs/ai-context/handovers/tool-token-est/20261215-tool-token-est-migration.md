---
created_at: 2026-12-15
updated_at: 2026-12-15
topic: tool-token-est-migration
status: resolved
affected_modules: [packages/tool-token-est, docs/migration-plan.md]
tags: [tool-token-est, migration, batch-5, strict-flags, knip, biome, real-pi, tui-mode, tmux-capture]
---

# tool-token-est migration into pi-kit: checks, comment pass, real-pi proof

## 1. Context & Problem

Batch 5+ of `docs/migration-plan.md` (observability packages, first of two): re-home
`~/Projects/pi-extension-tool-token-est` into `packages/tool-token-est`, behavior unchanged
(2 src modules / 185 lines, 2 test files / 13 tests). Same recipe as the watchdog, tmux-subagent,
and commit-guard migrations. Notable: the old package is ESM (`"type": "module"`, `node --test`)
with a real runtime dependency (`js-tiktoken`) and a `@earendil-works/pi-tui` entry renderer.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt**: keep the old package's `typebox` peerDependency.
  - **Failure Reason**: nothing imports it (dead config from an earlier draft); the workspace
    copies declare only what they use. Dropped on the port.
- **Attempt**: assign `result.toolName` (possibly `undefined`) into `toolName?: string`.
  - **Failure Reason**: `exactOptionalPropertyTypes` rejects explicit `undefined`
    (TS2412). Optional props that receive possibly-undefined values must be declared
    `?: string | undefined` (same pattern as the watchdog strict-flag migration).
- **Attempt (in tests)**: reuse the old `FakePi` shape verbatim — a `renderer?:` property that the
  factory later assigns, declared without `| undefined`.
  - **Failure Reason**: same TS2412 at the assignment site inside `registerEntryRenderer`. Declare
    the callback-typed optional property as `X | undefined` explicitly.
- **Gotcha**: pi swaps in a no-op UI context in every headless mode (`-p` text / `--mode json` /
    `--mode rpc` — wait: rpc DOES have a UI channel, but `ctx.mode !== "tui"` is still true there),
  so the entry append is gated off headless BY DESIGN (`src/index.ts` turn_end handler). A json run
  proves loading + the gate (zero entries), NOT rendering.
- **Gotcha (the TUI verification recipe)**: the stats block is TUI-only, so verify it by running the
  real interactive TUI inside a tmux pane and capturing the pane:
  ```bash
  tmux new-session -d -s tte-test -x 220 -y 50 \
    "cd /tmp/tte-load && pi --no-extensions -e <workspace>/src/index.ts --no-context-files; exec bash"
  sleep 12   # let the TUI settle
  tmux send-keys -t tte-test "<prompt forcing one bash tool call>" Enter
  sleep 45
  tmux capture-pane -t tte-test -p | grep '\[tool result\]'
  tmux kill-session -t tte-test
  ```

## 3. Decision & Verified Solution

### Kept in code (real landmines, one line each)

- `stats.ts`: the o200k_base encoder is lazy (`??=`) — loading the ranks is slow; text parts are
  joined with NO separator before encoding (BPE merges across the seam undercount by ≤1 token per
  block — accepted for a TUI estimate); images charged `4800/4 = 1200` tokens each, mirroring pi's
  compaction accounting so the TUI number matches pi's context math.
- `index.ts`: `appendEntry` data never enters the LLM context and persists across /resume; the
  `ctx.mode !== "tui"` gate keeps headless runs clean; colors/padding mirror the pi-metrics notice
  (`customMessageBg` / `muted` / `customMessageText`, one line tall).

### Migrated knowledge (now lives in this doc + README, removed from source)

- Design: no tool renderers are touched; one custom entry per tool result appended at `turn_end`
  (first point where all results of the turn are persisted), rendered via
  `registerEntryRenderer` — covers every tool including custom/extension tools, persists across
  resume, sits below the tool row, groups after the rows when one message calls several tools
  (trade-offs table lives in the README).
- `node:test` → vitest conversion: `assert.equal` → `expect().toBe`, `test` stays `test`; the fake
  `registerEntryRenderer` captures the renderer so the drawing tests run it against a fake theme
  (fg passthrough, bg recorded) and assert on `render(80)` output.
- knip: un-exported `ContentBlockLike`, `ToolResultLike`, `ENCODING_LABEL` (all internal-only,
  grep-verified); typecheck re-run after.

### Real-pi 1.9.0 proof (2026-12-15)

- Headless (`--mode json`, `--no-extensions -e <workspace copy>`, one forced bash tool call):
  exit 0, empty stderr, tool executed, ZERO `tool-token-est` entries — the TUI gate works.
- Real TUI (tmux pane, interactive pi, same flags): after one bash call the pane shows
  `[tool result] ~6 tokens · 18 chars · o200k_base` (`hello-world-12345\n` = 18 chars, 6 tokens —
  the numbers are correct); `tui.err` empty.

### Checks to re-run after any cleanup

```bash
cd /Users/jooooody/Projects/pi-kit/packages/tool-token-est
pnpm typecheck && pnpm check:biome && pnpm test      # 13/13 = the original node:test count
cd /Users/jooooody/Projects/pi-kit && pnpm knip      # pinned 5.88.1, must print nothing
```

## 4. Hard Constraints for Future AI

- NEVER send `appendEntry` data to the model or render it outside the TUI gate; headless modes must
  stay clean.
- KEEP `@earendil-works/pi-tui` pinned to the version `@earendil-works/pi-coding-agent` depends on
  (currently ^1.5.2) or the TUI types split into two declarations (TS2739).
- KEEP the token accounting mirrored to pi's compaction math (o200k_base, no-separator join,
  4800/4 per image) — a mismatch makes the TUI lie about context usage.
- NEVER trust a comment-only edit: diff the comment-stripped files before claiming "no behavior
  change".
