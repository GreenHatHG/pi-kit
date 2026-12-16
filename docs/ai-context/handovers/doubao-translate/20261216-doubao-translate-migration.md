---
created_at: 2026-12-16
updated_at: 2026-12-16
topic: doubao-translate-migration
status: resolved
affected_modules: [packages/doubao-translate, docs/migration-plan.md]
tags: [doubao-translate, migration, batch-5, strict-flags, knip, biome, real-pi, tui-mode, tmux-capture, doubao-server]
---

# doubao-translate migration into pi-kit: checks, comment pass, real-pi proof

## 1. Context & Problem

Batch 5+ of `docs/migration-plan.md` (capability/environment packages): re-home
`~/Projects/pi-extension-doubao-translate` (single 936-line `src/index.ts`, zero tests,
CommonJS, `strict` only — no strict-flag extras) into `packages/doubao-translate`, behavior
unchanged. Same recipe as watchdog / tmux-subagent / commit-guard / tool-token-est /
pi-extension-metrics. The package talks to a live doubao server (TCP 127.0.0.1:8765 on the
Mac via launchd `com.jooooody.doubao-server`), so real-pi verification could exercise the
full translation path end-to-end.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt (tests)**: fake the doubao reply for a batched request as plain prose with no
  `【n】` markers.
  - **Failure Reason**: multi-unit requests are split back on markers; a marker-less reply
    makes `splitTranslation` return null → `translateText` returns null. Fakes MUST echo the
    `【1】…\n\n【2】…` shape for multi-unit batches (also accepts the ASCII `[n]` / `〔n〕`
    forms doubao normalizes to).
- **Attempt (tests)**: expect a translated table to REPLACE the original rows in place.
  - **Failure Reason**: upstream `reassemble` behavior for a table chunk is: original table
    kept, rebuilt (translated) table APPENDED below it (no » prefix — a » would break the
    TUI table parser). It looks like a double render; it is upstream behavior, not a port bug.
- **Attempt (tests)**: `vi.runAllTimersAsync()` after arming the health poll.
  - **Failure Reason**: it runs timers to exhaustion — including the 1h give-up deadline —
    so the poll is dead before the test flips `healthCheck` to healthy. Use stepwise
    `vi.advanceTimersByTimeAsync(5_000)` instead.
- **Attempt (tests)**: tuple type `[string, string?]` for recorded statuses/notices.
  - **Failure Reason**: TS2345 — `[string, string | undefined]` is not assignable to
    `[string, string?]` under `exactOptionalPropertyTypes`. Use `[string, string | undefined]`.
- **Gotcha**: `http.RequestOptions.socketPath` is optional, so under
  `exactOptionalPropertyTypes` you CANNOT do `opts.socketPath = undefined` for the TCP
  fallback (the original did). Destructure it out instead:
  `const { socketPath: _drop, ...withoutSocket } = opts; request({ ...withoutSocket, host, port })`.
- **Gotcha**: `noUncheckedIndexedAccess` turns every `f[1]` / `lines[i]` / `parts[i]` into
  `T | undefined`. The port adds `?? ""` / `!== undefined` guards that are all no-ops at
  runtime (same pattern as the bash-guard strict-flag fallout).
- **Gotcha**: header table cells ARE translated (units exist for row 0 too), not only the
  data rows — a fake reply with only data-cell markers leaves header slots unfilled and
  triggers the per-segment retry path.
- **Gotcha**: the doubao server's `/health` returns `ok:true` even when `/translate` would
  fail — health never hits the doubao page, so health-based retry is not a delivery guarantee.

## 3. Decision & Verified Solution

- **Chosen Approach**: re-home with the established recipe; split the 936-line closure into
  testable modules with dependency injection instead of one file (matches the
  tool-token-est / pi-extension-metrics shape):
  - `src/state.ts` — `/zh` display flag persistence (`~/.pi/agent/cache/doubao-translate-state.json`)
  - `src/transport.ts` — tunnel-socket scan + `/translate` + `/health` (never rejects;
    probes `/tmp/doubao-http-*` sockets newest-first, TCP 8765 fallback; `lastFailReason`
    module state + `lastFailureReason()` / `recordFailReason()` accessors)
  - `src/markdown.ts` — pure: `mostlyCJK`, `splitCode`, `reassemble`, `splitTableRow`,
    `rebuildTable`, `quotePrefix`, `keepListsApart`, `SEP`
  - `src/translate.ts` — pure pipeline over an injected `translate(prose)`:
    `createTranslator` = units → `chunkUnits` (9000-char AI-channel cap) → marker batch →
    `splitTranslation` → `fillMissing` retry; 5-request semaphore
  - `src/controller.ts` — gates, footer status (`doubao-zh` key), fail notice, health-poll
    retry-once; `createController({ translateText, healthCheck })`
  - `src/index.ts` — thin wiring: `message_end`, `/zh` (+20-reply backfill), `/translate`,
    markdown transformer
- **Behavior unchanged**: all gates (length 12 / mostlyCJK / dedupe), force mode bypass,
  latest-failure-only inline notice, one auto-retry after tunnel recovery, watchdog_decide
  control-plane exemption, `»`-after-markdown-marker prefixing, list-delimiter switching.
- **Checks**: `pnpm typecheck` clean (strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes),
  `biome check` clean (fixed: 3× `noAssignInExpressions` from `while ((m = re.exec(x)) !== null)`
  rewritten as `m = re.exec(x); while (m !== null) { …; m = re.exec(x); }`, 1×
  `useIterableCallbackReturn` from a forEach arrow returning an assignment),
  `pnpm knip` clean (dropped unused `STATE_FILE` export, un-exported `Controller` interface),
  29/29 vitest tests (markdown 9, translate 12, controller 7 with fake timers; the original
  package had ZERO tests — these are new coverage of the pure pipeline).
- **Independent verification (2026-12-16, adversarial, VERDICT: PASS)**: differential parity
  harness drove ORIGINAL and PORT side-by-side through a mock pi + deterministic fake doubao
  unix-socket server — 14/14 scenarios byte-identical (prose/code/tables/lists, gates,
  watchdog_decide exemption, marker-loss retry, oversized, force paths) including ui event
  logs; adversarial probes (garbage JSON → no hang, black-holed socket → 3s health bound,
  refused socket → TCP fallback, MIN_LENGTH 11/12/13 boundary) all identical; real TUI
  re-confirmed with the live server. Harness assets were in /tmp and deleted after.
- **Real-pi 1.9.0 proof (2026-12-16, doubao server live)**:
  - Headless (`--mode json`, `--no-extensions -e <workspace copy>`): exit 0, empty stderr,
    reply produced, no extension output in the json stream.
  - Real TUI (tmux pane, workspace copy): reply renders as `original → »»»… separator →
    translation with » per line` — full live translation through the real doubao server.
  - Parity: the same prompt through the OLD copy (`~/Projects/pi-extension-doubao-translate`)
    renders the identical pattern (including the upstream quirk that the original text shows
    above the separator and again inside the translated block — `translateText` returns
    original + appended translation, and the transformer appends that whole string after a
    second separator; upstream behaves the same, so it is NOT a port regression).

### Kept in code (real landmines, one line each)

- `transport.ts`: AI-channel latency grows with body size — client timeout (300s) must never
  be shorter than the server's; tunnel sockets are bare `/tmp/doubao-http-*` files, dead ones
  can still be newest by mtime (probe-connect in order, TCP last); `/health` passing says
  nothing about `/translate`.
- `translate.ts`: the 9000-char cap exists because the AI channel summarizes instead of
  translating past it; a single oversized unit is never split mid-sentence — it fails;
  `MARKER_RE` is module-level `/g` state, reset before each use; doubao normalizes `【n】` to
  `[n]`/`〔n〕` — the splitter must accept all three.
- `markdown.ts`: mostlyCJK's 0.3 ratio plus the ≥8-consecutive-CJK-run rule (ASCII-diluted
  Chinese); `rebuildTable` escapes raw pipes in translated cells and copies the alignment
  row byte-identical; translated tables must stay raw markdown (no » prefix).
- `controller.ts`: fromRetry=true must never re-arm the health poll (one auto retry, then
  manual `/translate` only); failures are NEVER `notify(error)`-ed (permanent chat line) —
  the inline notice + footer hint carry them; setStatus is optional (older pi builds).
- `index.ts`: `watchdog_decide` is control-plane — bundled after the final reply text, must
  not disqualify it; refresh works by calling `setHiddenThinkingLabel("Thinking...")` (pi
  re-renders every assistant component; a custom hidden-thinking label gets reset).

### Migrated knowledge (now lives in this doc + README, removed from source)

- Design: transport choice (VPS unix-socket tunnel from tssh-vps.sh vs Mac launchd TCP
  server), the refresh trick, the batching/marker protocol, backfill-after-/zh semantics
  (visible path only via `buildContextEntries()`, last 20 replies — abandoned branches after
  /tree sit at the file tail and would win a `getEntries()` scan), manual `/translate`
  turning display on, status footer lifecycle (3s success linger, 10s failure hint).
- **Transport and batching**: keep `service: "1"` for the AI channel. Machine-channel output is not a substitute. Merge table cell maps across batches so a later batch cannot drop earlier cell translations.
- **Visible reply selection**: `/translate` and `/zh` backfill use `buildContextEntries()`. `/tree` navigation does not emit per-message replay events; successful translation of an abandoned branch can look like failure. Manual `/translate` allows tool-call messages, while auto/backfill reject real tool calls.
- **List rendering**: compare original and translated list markers at the same indentation. A trailing nested bullet must not hide the parent ordered list; keep the delimiter switch that starts a new translated list.
- Verification recipe (tmux capture, the same as tool-token-est's). Original incident records are preserved in the [historical archive](../../archive/doubao-translate/INDEX.md).

## 4. Hard Constraints for Future AI

- NEVER translate thinking blocks or tool calls. Automatic translation and `/zh` backfill use only the last text block of an assistant message without real tool calls (`watchdog_decide` exempt). Manual `/translate` may use the last text block of a tool-call message on the visible path; keep its force-mode bypass.
- NEVER let a request body exceed the 9000-char AI-channel cap, and never split mid-sentence.
- KEEP the client timeout (300s) >= the server's wait; KEEP the health poll retry-once
  semantics (no infinite polling loops).
- The doubao server is a live external dependency: unit tests must inject a fake
  `translate`, never hit TCP 8765.
- `~/.pi/agent/cache/doubao-translate-state.json` is the USER's real display state — tests
  must never write it (only `/zh` and `/translate` write; controller tests don't touch it).
- NEVER trust a comment-only edit: diff the comment-stripped files before claiming
  "no behavior change".
