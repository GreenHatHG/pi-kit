---
created_at: 2026-12-12
updated_at: 2026-12-12
topic: watchdog-comment-policy-migration
status: resolved
affected_modules: [packages/watchdog, packages/contracts]
tags: [watchdog, comments, landmines, handover, design-intent]
---

# Watchdog Comment Cleanup: Where the Design Knowledge Moved

## 1. Context & Problem

A 2026-12-12 cleanup applied the strict comment policy ("landmines only": a comment stays only if it names a third-party quirk, a silent-failure risk, or a race, on the exact line that bites) to `packages/watchdog` and `packages/contracts`. Tests keep their why/fixture comments; production code does not. Most removed comments were not noise — they were design intent. This file maps each removed piece of knowledge to where it now lives, so the reasoning stays findable without re-introducing comment walls.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt**: keeping "why" paragraphs as inline comments under a landmines-only policy.
  - **Failure Reason**: two rule systems in one file. Readers cannot tell which comment is load-bearing; the walls grow back. Design intent belongs in docs and commit messages, not beside every statement.

## 3. Decision & Verified Solution

Policy split: a comment survives only if it names a pi/jiti quirk, a silent-failure risk, or a race at its exact line. Everything else migrated:

### Kept in code (real landmines)

| Location (post-cleanup) | Kept because |
|---|---|
| `state.ts` `STATE_KEY` block | jiti `moduleCache: false` split-module-graph bug, the historical Oct-23 decisionWindow loss |
| `status.ts` `renderStatus` | pi exits on an uncaught timer error; stale-ctx throw swallow |
| `status.ts` `emitSafely` | stale pi handle after reload throws |
| `decide-tool.ts` execute | throw-vs-isError pi quirk; guarded window for schema-slip in blocked-tool turn |
| `decide-tool.ts` terminate note | `terminate: true` is not an abort — no synthesized "request ended" row |
| `policy.ts` `stopWatchdog` | ON_STOP idempotence (child process re-running the chain); pidfile written at stop time, not session_start, because the spawned chain compares `$PPID` against it |
| `countdown.ts` ESC / deadline paths | abort commits returned entries — stray-draft hazard (v3.1 handover fact) |
| `fold.ts` range logic notes | fail-closed folding, mistake-row retention |
| `constants.ts` prompt-string clauses | model-behavior traps ("don't restate", "[Automated watchdog check" prefix, "keeps sending") — each clause answers a model mistake observed in practice |
| `contracts/events.ts` | EventEmitter drops return values — the mutable `answer` slot is the only channel |

### Migrated (removed from code, lives here or in an existing doc)

- **State-field semantics** (`state.ts`, `decision-card.ts` field docs): the frontmatter-having docs below plus the v3.1 handover §3 cover them. Field-by-field notes: `DecisionWindow` = one decision exchange (nudge → settle); `decision/note` = the answer; `aborted` = ESC; `userInterjected` = user message mid-check; `failed/failureMessage` = provider error; `mistake` = wrong tool or text-only answer, shown once in the next check's prompt; `suspended` on the card = captured at stop time because a user message between stop and settle would resume us and change what the card says.
- **`WatchdogStatus` tri-state rationale**: one field beats two independent booleans (`running` + `suspended`) because the impossible combo (both true) can no longer be written; `isRunning()`/`isSuspended()` are read-only views.
- **`PendingProactiveStop` deferral**: a `pi.sendMessage` from inside a running tool only lands at turn_end, after the AI's wrap-up text — the marker must wait until settle to be the range's last row.
- **Prompt wording design** (`constants.ts` DECISION_MESSAGE / DEFAULT_MESSAGE blocks): see "kept in code" — the multi-line rationale for each clause stays in code, only the redundant single-line summaries were removed.
- **Fold invariants** (`fold.ts` header): an exchange folds only on a terminal marker with the same `exchangeId`; fail closed; pure over saved messages; proactive stop folds the mirror image (range ENDS at the marker). Details: archive `watchdog-decide-plan.md` §fold + `CHANGELOG.md`.
- **`runWasAborted` / `decisionOutcome` ordering**: the answer outranks `failed` because only a real `watchdog_decide` call produces an answer; being wrong must cost a retried check, never a lost answer. The abort read takes the NEWEST assistant row — a terminated tool-batch run carries no "aborted" row at all.
- **`turnCarriesText` / `lastAssistantTextFromBranch`**: pi saves the assistant message before its tool batch runs, so the branch already holds it at execute time; scan backwards so a retried run cannot fool it. Fail open when the row is missing: never block a stop on a guess, and the silent-stop warn fires once per run then fails open (one wasted round trip beats an infinite remind-loop).
- **`onMessageEnd` supersede semantics**: pi delivers a queued nudge as `steer` without ending the run, so `hasPendingMessages` reads false by settle time — the user-row scan is the only interjection signal.
- **`onAgentStart` not clearing `interrupted`**: another extension can start a run, so only a real user message clears it.
- **Session lifecycle resets** (`watchdog.ts` factory): the factory re-runs per session but jiti keeps modules cached — `toolRegistered` must be cleared or the new session's empty tool table never gets `watchdog_decide`; `pendingProactiveStop` must not follow us into a new session; renderers must register at factory time because a resumed session replays saved nudge messages.
- **`startWatchdog` details**: register tool once and never remove (prompt-cache stability); skip the running=false blip on restart so integrations don't read it as finished; pass the current ctx because `activeCtx` may be stale after session replacement.
- **Mode policy** (`mode.ts`): `once` shuts down on AI stop, `keep` only naps and the next user message resumes (settings kept, nudge count reset, ON_STOP may fire once per run).
- **`enabler.ts` reload rule**: no auto-start after `/reload` — no real work happened between reloads, and `/watchdog` restarts manually.
- **Config/env parsing** (`config.ts`): strict key=value, message takes the rest of the line, `PI_WATCHDOG=0/false` means off; bad values surface as a visible warning, never a silent skip.
- **External-check contract** (`check.ts`/`policy.ts` + `contracts/events.ts`): synchronous one-shot answer via the mutable payload slot; `{ decision: "done" }` stops hard (keep mode cannot nap and re-arm) because an external checker verified completion; `{ decision: "continue", message }` replaces the model check and the boundary sends the message as the work-turn entry.
- **`publishState` payload semantics** (`status.ts`): `checkTurn: true` means consumers must let a stop through — every tool but watchdog_decide is blocked, so a work-demanding refusal is unsatisfiable (done×verification deadlock); `publishStopped` fires only on full stops, never a keep-mode nap.
- **`recordProactiveStop` / `markProactiveStop` ordering**: card and marker share the exchangeId so they read next to the range they explain; the marker names the toolCallId so folding locates the range without depending on save order.
- **Empty-streak accounting**: only true silence counts — a mistake changes the next prompt and a failure is the provider dying, neither is "the model went quiet"; the warn fires once at the threshold.
- **Card rendering details** (`decision-card.ts`): entry ids are remembered in process-global sets because components live in pi's finished-entry cache and outlive module graphs; `box` built lazily because a subclass field is not set until `super()` returns; the streak suffix distinguishes one glitch from a broken model.
- **README (Chinese, user-facing)** already carries the user stories and guard-rail behaviors (restored sessions, Esc, keep mode, ON_STOP, empty replies). Do not duplicate it here.

Primary references: `20261120-watchdog-cross-plugin-coordination-redesign.md` (v3/v3.1 boundary design, countdown semantics, cross-plugin rules), `20261211-watchdog-real-pi-load-test.md` (real-pi verification), archive `watchdog-decide-plan.md` + `CHANGELOG.md` (fold protocol, historical decisions).

## 4. Hard Constraints for Future AI

- NEVER re-add a comment that restates what the code does; the design intent lives in this file and the referenced docs.
- ALWAYS check this file before "cleaning up" a landmine comment: the survivors are third-party quirks, not style choices.
- NEVER migrate a comment's knowledge into the code's commit message alone — commits get rebase-dropped; this file is the searchable home.
