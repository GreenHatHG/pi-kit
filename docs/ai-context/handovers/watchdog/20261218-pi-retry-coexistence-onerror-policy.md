---
title: pi-retry coexistence and the piKit.watchdog.onError policy
date: 2026-12-18
updated_at: 2026-12-18
status: resolved
tags: [watchdog, pi-retry, coexistence, piKit, onError, agent_before_settle, messageFreeRetries, e2e]
---

# pi-retry coexistence and `piKit.watchdog.onError`

## 1. Problem

Goal: pi-retry runs by default and owns response recovery; watchdog (manually enabled) checks task completion only after a usable response. Hard rules: watchdog never nudges while a retry is pending, never restarts a spent retry budget, and keeps working alone when pi-retry is absent. Upstream pi-retry 0.11.6 exposes no ownership API: `pi-retry:started/completed/cancelled` events carry only `{ retryId }`, `cancelled` conflates abort/exhaustion/decline, and initial permanent failures emit no lifecycle at all. So watchdog cannot detect "retry pending" vs "retry exhausted" — the two are byte-identical at the settle boundary (error row, no booked continuation).

## 2. Pitfalls & Failed Attempts

- **Sticky `pi-retry:started` presence flag** (watchdog listens for the event): rejected. Seeing one retry does not establish ownership of the NEXT error; survives neither late subscription nor reload; permanent failures never emit `started`; and "clear on cancelled" breaks because `cancelled` conflates exhaustion with abort. It is also plugin-specific coupling via events — same coupling, worse semantics.
- **Status query API in pi-retry** (fork or upstream change): rejected. User refused upstream coupling; unnecessary once the boundary-composition design landed.
- **Moving the `event.continue` guard BEFORE decision-window closure**: WRONG. `packages/watchdog/tests/boundary-composition.test.ts` pins that an ANSWERED check still closes (continuation + card) even when a prior handler booked the turn. The guard stays after window bookkeeping; a failed check closing as a card costs no budget and does not conflict with a booking.
- **Project settings in an UNTRUSTED project are silently empty.** `SettingsManager` drops the whole project `.pi/settings.json` when `projectTrusted` is false (`settings-manager.js:361-363`). A headless `pi -p` run in `/tmp` never trusts, so `piKit.*` read via `getSettings()` returns nothing and every policy test looks like the default. Trust lives in `~/.pi/agent/trust.json` (macOS paths are `/private/tmp/...`). Symptom: identical nudge counts in both policies.
- **`setup()` in watchdog tests registers the mock plugin BEFORE you can add handlers.** A "recovery plugin" registered after `setup()` runs AFTER the watchdog — its booking is invisible, and the test silently exercises the wrong order. Use `createMockRuntime()` + `rt.pi.on(...)` + `rt.newPlugin()` (see `boundary-composition.test.ts` setupWithPriorHandler).
- **`pi -p --mode json` hides the nudge in `message_end` parsing.** Boundary drafts commit as `entry_appended` events (`entry.customType === "pi-watchdog:nudge"`). Count those, not message events.
- **A dead provider via `registerProvider` needs a literal `apiKey`.** Unset `$ENV` key fails at preflight ("no API key") before any run — no assistant error row ever exists. `apiKey: "sk-dead"` + `baseUrl: http://127.0.0.1:1/v1` produces real retryable transport errors ("Connection error.: bad port").

## 3. Decision & Verified Solution

Composition (all in watchdog + contracts, zero upstream changes, zero pi-retry imports):

1. **Shared config**: settings.json gets one `piKit` key shared by all pi-kit plugins; each plugin reads only its own subsection, so sections for uninstalled plugins are inert. Types live in `packages/contracts/src/config.ts`.
2. **`piKit.watchdog.onError: "nudge" | "stop"`** (default `"nudge"`). At `agent_before_settle`: window bookkeeping → interrupted check → existing `event.continue` guard → NEW gate — if the branch's newest assistant row is `stopReason: "error"` (`run-scan.ts branchEndsWithAssistantError`) and nothing was booked: `"stop"` → notify + yield (terminal), `"nudge"` → countdown as today.
3. **Load order is a hard requirement**: pi-retry before watchdog in `packages`. Handler order is registration order; the guard can only see a booking made by an earlier handler.
4. **pi-retry profile**: `piRetry.messageFreeRetries: true` — backoff is awaited inside `agent_end`, the retry is booked at `agent_before_settle` via `context_edit` (hides the failed row from projection; raw history keeps it) + `continue: true`. The failed spell settles exactly once, AFTER recovery finishes. The default detached mode (false) settles the failed spell while backoff sleeps outside the host — subagent notices and watchdog bookkeeping fire early; unsupported by design.

Evidence — real pi 1.9.0, scratch project `/tmp/pikit-e2e` (dead provider, `PI_WATCHDOG="timeout=1 max=2"`, `-p --mode json`, count `entry_appended` nudges):

- nudge policy: 1 nudge over 10 error rows (standalone rescue works).
- `onError: "stop"`, no pi-retry: 0 nudges over 5 error rows (terminal).
- pi-retry 0.11.6 inline + `onError: "stop"`: sequence `agent_start → error(+context_edit entry) → agent_start → error(+entry) → agent_start → error(+entry) → agent_start → error → agent_settled`. Exactly ONE settle, after recovery exhausted; 0 nudges. The `agent_before_settle`/`context_edit`/`_prepareRetry` seams all work on 1.9.0 though upstream CI targets 1.10.0.

Suites: watchdog 165/165 (new `tests/error-policy.test.ts`), tmux-subagent 99/99 (one pre-existing flake), run-limit 52/52, typecheck + biome clean.

## 4. Open Items

- `~/.pi/agent/settings.json` still points at the old watchdog copy; switching it + installing pi-retry globally is the operator's call (see migration-plan "BLOCKING for using the workspace copy").
- If pi-retry's budget semantics change upstream (e.g. new stopReason handling), the error-row gate is intentionally coarse (any `error` row) — revisit only if a row type appears that is BOTH final-for-pi-retry AND retryable-by-watchdog.
