---
created_at: 2026-11-20
updated_at: 2026-12-27
topic: watchdog-cross-plugin-coordination-redesign
status: resolved
verified_at: 2026-12-11 (real pi 1.9.0 load test of the pi-kit packages/watchdog copy — see 20261211-watchdog-real-pi-load-test.md)
affected_modules: [packages/watchdog, pi-extension-goal-mode, pi-extension-tmux-subagent, pi-kitmux, pi-extension-run-limit, pi-vcc, packages/contracts]
tags: [watchdog, coordination, agent_before_settle, agent_settled, done-gate, veto, decoupling, race, event-loop, pi-0.87, in-boundary-countdown, v3.1]
---

# Watchdog Cross-Plugin Coordination Redesign (v3.1 — requires pi ≥0.87.0)

> **v3.1 (2026-12-05)**: the watchdog's countdown moves INSIDE the `agent_before_settle` handler (the host awaits it, so the settle loop blocks during the wait). The v3 revival send on `agent_settled` is deleted — see §2a "v3 revival send" and §3 design. Other plugins (goal-mode, verification-gate) keep the plain v3 self-gate pattern (decide instantly, no countdown).

## 1. Context & Problem

The watchdog (pi-watchdog / pi-kit packages/watchdog) publishes 3 bus events (`watchdog:state`, `watchdog:check`, `watchdog:stopped`) + 1 query event (`watchdog:state:query`), and writes 4 custom message types (`pi-watchdog:nudge/continuation/fold/stopped`) into session history. Consumers: goal-mode, tmux-subagent verification-gate, kitmux kitty-tab-sync, run-limit, pi-vcc — each copies or mirrors watchdog state.

Root cause: pi lacked a host-level answer to "may this session be considered finished?" — `agent_settled` (pi 0.80.5+) is notification-only, so every plugin compensated with fire-and-forget followUp sends, mirrors, and sniffing. **On 2026-09-21 pi v0.87.0 shipped `agent_before_settle`, an actionable done-gate** (the Claude-Code-Stop-hook equivalent; upstream request was earendil-works/pi#8213, auto-closed no-action). This redesign v3 rebuilds coordination on that host primitive. Local source of truth: `/Users/jooooody/Projects/pi` at tag v0.87.1.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

### 2a. Pre-v3 design attempts (still valid history)

- **Attempt**: mutable `event.answer` slot on a synchronous emit (`watchdog:check`).
  - **Failure Reason**: EventEmitter drops return values; reply must be written onto the payload; "first valid answer wins" is actually "last writer wins"; a listener throw propagates into the watchdog's timer (uncaught timer throw kills pi).
- **Attempt**: registry of "obligations" + central driver plugin that polls it.
  - **Failure Reason**: mandatory install — the "optional watchdog" problem moves one package left; a dead plugin leaves the registry populated forever.
- **Attempt**: leader election — first plugin to register owns the timer (globalThis flag).
  - **Failure Reason**: correctness depends on unload timing and load order; owner-death needs generation counters.
- **Attempt**: shared "obligations registry" module with merged multi-source messages.
  - **Failure Reason**: over-engineered. The host queue (`isIdle()`/`hasPendingMessages()`) IS the coordination primitive.
- **Attempt**: "timer doesn't fire while a run is active" reasoning.
  - **Failure Reason**: WRONG — `setTimeout` fires at its deadline unconditionally; the callback must re-check `ctx.isIdle()` at fire time (timer-fires ≠ timer-acts).
- **Attempt**: trusting `agent_settled` to mean idle for ALL handlers in the same emit (pi 0.85.x semantics).
  - **Failure Reason**: within one settle emit, an earlier handler's fire-and-forget `sendMessage` synchronously set `_isAgentRunActive = true`, so later handlers read `isIdle() === false`. **Superseded on 0.87.0**: sends requested from `agent_settled` handlers are now DEFERRED until all settled handlers finish — handlers see `isIdle() === true` for the whole dispatch, so the old "atomic window" gate no longer suppresses later senders (they all pass it). Compensation rule deleted, not kept.
- **Attempt**: `await pi.sendMessage(...)` inside an `agent_settled` handler.
  - **Failure Reason**: recursive nested settle spells; handler suspends until its own nested `agent_settled` re-entry completes.
- **Attempt (v2 rule 2, SUPERSEDED by v3)**: settle-loop drives all sends via fire-and-forget `sendUserMessage` + `isIdle()/hasPendingMessages()` gate.
  - **Failure Reason**: the gate reads live state that the 0.87.0 deferral no longer mutates (all senders in one spell pass the gate); sends via deferred settled actions are exposed to the #11955 silent-drop hazard; `agent_before_settle { continue: true }` does the same job in-band with none of these problems.
- **Attempt (v2 rule 4, SUPERSEDED by v3)**: done arbitration via W importing V's pure function (`import { refuseDone } from ".../verification-gate/rules"`).
  - **Failure Reason**: static plugin→plugin import is an industry anti-pattern (VS Code extensions can't import each other; OSGi mandates interface/service-registry coupling; npm optional peers still need runtime checks). Breaks graceful-absence: V missing → W fails to load. Industry rank-1 is the host-level vetoable hook — which pi 0.87.0 now provides. No contracts indirection needed either.
- **Attempt**: deriving "will the session continue" from broadcasts + mirrored copies (current `watchdog:state` design).
  - **Failure Reason**: k8s `observedGeneration` lesson — a stored flag written by another component lies when that component dies/reloads; kitmux's mirror + `:query` resync exist purely to patch staleness.
- **Attempt (2026-12-16)**: reading `event.continue` in an `agent_settled` handler to detect "was this boundary continued".
  - **Failure Reason**: wrong signal — `agent_settled` fires only when NO handler requested a continuation (chain-dead signal), so the flag is always `false` there. Settle-side completion detection needs no boundary read at all; the one model-driven stop that is not a completion (`wait_user`) comes from the `watchdog:stopped` payload.
- **Attempt (2026-12-16)**: a read-only `agent_before_settle` handler mirroring `event.continue` into a flag for later use at settle.
  - **Failure Reason**: registration-order hole — a handler registered BEFORE the watchdog never sees the watchdog's later proposal (false "completion" → mid-task nudge); registered AFTER, it starves whenever the watchdog books every boundary. Fix: do not register a boundary handler for detection at all (see §3 v3.2 gate design).
- **Attempt (v3 design 2b, SUPERSEDED by v3.1)**: countdown timer outside the loop; on `agent_settled` (= chain dead) + outstanding obligation → revival send via `sendMessage(msg, { triggerTurn: true })`.
  - **Failure Reason**: not broken, but strictly worse than the in-boundary countdown (v3.1). The revival path is an out-of-band send → keeps the #11955 silent-drop hazard in the design, needs its own budget + re-check + a second code path, and "AI said done but we wake it once to be sure" costs a run AFTER the session visibly settled. v3.1 does the same job in-band: one mechanism, no out-of-band send, Esc/user-input cancel preserved, and a stray nudge entry never lands if cancelled before returning. Cost accepted: the session shows busy for the whole countdown (see §3 fact 4).

### 2b. pi 0.85.x → 0.87.1 upgrade traps (web-researched, changelog + types.ts diff verified)

- **Gotcha**: `pi.sendUserMessage(text, { deliverAs: "followUp", triggerTurn: true })` (in old doc samples).
  - **Failure Reason**: `triggerTurn` is NOT a `sendUserMessage` option — it always triggers a turn. The flag belongs to `sendMessage`. API mixup present in the v2 doc.
- **Gotcha**: relying on #11955 being fixed.
  - **Failure Reason**: "throwing deferred agent_settled action drops every later deferred action" (agent-session.ts:881-890, one shared try/finally, no per-action catch) was filed against 1.4.0 and closed `not_planned` — **still broken in 0.87.1**. Wrap any settled-send in try/catch, or use the boundary instead.
- **Gotcha**: tools without `parameters` schemas / non-JSON tool `details` (0.86.0 breakings).
  - **Failure Reason**: schema-less extension tools are now rejected at registration (#9300); `ToolCall.arguments`/`ToolResultMessage.details` restricted to JSON-compatible values. Audit `watchdog_decide` and decision-card details.
- **Gotcha**: goal-mode returning `systemPrompt` from `before_agent_start`.
  - **Failure Reason**: 0.86.0 semantics: a returned prompt now REPLACES the whole prompt and persists as transcript deltas across resume and `/tree` navigation. Prefer mutating `event.systemPromptOptions` sections; add session-start cleanup if state was assumed session-transient.
- **Gotcha**: `context` handlers on full transcript (0.87.0 breaking).
  - **Failure Reason**: they no longer see system messages (prompt/tools restored by host after handler); full-transcript transforms must move to `context_with_system`.
- **Industry verdict (web-researched)**: direct static import between plugins = anti-pattern everywhere; ranked patterns: (1) host-level vetoable done-gate with block cap (Claude Code Stop hook, 8-block cap; Cursor loop_limit 5; OpenHands stop-hook), (2) shared contracts package (OSGi Import-Package), (3) optional dynamic import + runtime presence check (VS Code `getExtension()` → undefined). v3 uses rank 1 because pi now ships it.

## 3. Decision & Verified Solution (v3 — "boundary-driven, not send-driven")

### Verified runtime facts (source-checked in /Users/jooooody/Projects/pi @ v0.87.1)

- `emitBoundary` (packages/coding-agent/src/core/extensions/runner.ts:928-972): handlers run sequentially in install order; each sees `{ entries, continue, context }` accumulated so far; `if (handlerResult?.continue !== undefined) shouldContinue = handlerResult.continue` — **a later handler returning defined `continue` OVERWRITES earlier decisions; returning `undefined` passes through**. Handler throws are caught+logged, accumulated decision survives. BUT if `buildContext` throws (invalid entries), `valid = false` and the whole result is WIPED to `{ entries: [], continue: false }`.
- Cadence (agent-session.ts:1475-1489 `_runAgentPrompt`): loop = prompt/continue → `_handlePostAgentRun` → `_runBeforeSettleBoundary()`; boundary returns true → `agent.continue()` → **boundary fires again after every continued run**; `agent_settled` fires ONCE in the `finally`, only when nobody continued and queues are empty → `agent_settled` is now precisely the "chain dead" signal.
- Entry-append is MANDATORY (agent-session.ts:1541-1550): `shouldContinue = result.continue || agent.hasQueuedMessages()`; then `if (shouldContinue && !finalContext.canContinue)` → error "requested continuation without runnable model context" and return false. `canContinue` requires the projected context to NOT end on an assistant message (unless pending custom/queued messages exist). The model's "done" reply IS an assistant message, so **a bare `{ continue: true }` after a done-reply does nothing — the appended custom-message entry is what makes continuation runnable**.
- Queued user messages force continuation even if every handler vetoes (`result.continue || hasQueuedMessages()`) — the veto cannot block a user-queued turn (correct; not its job).
- No handlers registered → `_runBeforeSettleBoundary` short-circuits to queue-drain (graceful absence costs nothing).
- #11955 hazard confirmed unfixed in 0.87.1: deferred settled actions run in one try/finally; one throw silently drops the rest.
- Unchanged in window (types.ts diff v0.85.1↔v0.87.1): `sendUserMessage`/`sendMessage` signatures, `ToolCallEventResult { block, reason, terminate }`, `ctx.isIdle()`/`hasPendingMessages()`, steer/followUp queue semantics, `followUpMode`, `pi.events` bus. New in 0.86.0: `pi.on()` returns an unsubscribe function; `ctx.modelRegistry.stream()` for nested model calls.

### v3.1 verified runtime facts for the in-boundary countdown (source-checked in /Users/jooooody/Projects/pi @ v1.8.0, docs extensions.md)

- **Awaiting inside the handler is supported and blocks the settle loop.** `_runBeforeSettleBoundary()` does `await emitBoundary(...)` with NO timeout in pi core (no doc, changelog or issue states a handler timeout; the oh-my-pi fork's 30s `EXTENSION_HANDLER_TIMEOUT_MS` is fork-only). Official docs/examples await slow work in this boundary (a checks-gate example awaits `pi.exec(..., { timeout: 120_000 })` inside it). Prior art: Claude Code "relay" Stop hook sleeps in-hook under its own timeout budget.
- **Abort (Esc) during the boundary is safe by host design**: `AgentSession.abort()` sets `_abortDuringBeforeSettle = true` (agent-session.ts:2671) → after handlers return, `_runBeforeSettleBoundary` commits valid entries but SUPPRESSES the continuation (`if (this._abortDuringBeforeSettle) return false`, line 2136; docs: "valid returned entries are still committed, but requested continuation is suppressed"). So Esc can never be lost — worst case it takes effect when the handler resolves.
- **pi will NOT cancel a boundary handler for you**: the maintainer explicitly refused to race handlers against the abort signal (issue #6234, fix reverted: "handlers MUST observe the signal... bad extensions must be fixed there"). `ctx.signal` at `agent_before_settle` reads `agent.signal` = `activeRun?.abortController.signal`, and the run's activeRun is gone by boundary time → treat it as UNDEFINED here; never build the countdown race on it.
- **During the boundary await the session reads busy**: `_isAgentRunActive` stays true until `_emitAgentSettled` in the `finally`, so `ctx.isIdle()` is FALSE inside the countdown — do not use `isIdle()` as a cancel condition there. The TUI stays responsive: typing works, Enter queues (queued user messages force continuation regardless of handler vetoes), Esc aborts (fact above).
- **Stray-entry hazard**: because abort commits returned entries, a nudge draft returned after an Esc lands in the transcript unanswered. Instant-cancel needs extension-side detection (watchdog already has the terminal-input listener; treat Esc keypress during countdown as cancel) — host suppression is only the backstop.
- **Pause-on-typing cannot outlive the boundary**: if the handler returns, the session settles and this idle spell is gone (no boundary again until the next run). Holding = keep polling inside the handler; bound the total hold (v3.1 uses a maxHold cap) so an editor left open cannot pin the session busy forever.

### v3.1 watchdog design (in-boundary countdown; supersedes v3 design 2b)

W registers `agent_before_settle` (LAST — install order = handler order) and owns the countdown in-band:

```ts
pi.on("agent_before_settle", async (e, ctx) => {
  if (!isRunning() || state.interrupted) return;       // ESC stopped the last run: no nudge
  const deadline = Date.now() + timeoutMs;
  const holdLimit = Date.now() + MAX_HOLD_MS;          // bound pause-on-typing
  while (Date.now() < deadline) {
    await sleep(POLL_MS);                              // 250ms tick; renderStatus each tick (⏱23s … ⏱✍)
    if (escSeen()) return;                             // instant Esc cancel: no entries → no stray draft
    if (editorHasText(ctx) || userActive()) {          // ⏱✍ pause: hold the deadline in place
      deadline += POLL_MS; if (Date.now() > holdLimit) return; // give this spell up, session settles
      continue;
    }
  }
  if (emptyStreak() >= 3) { warnUser(); return; }      // model looks broken: stop paying
  if (++cap >= maxNudges) { stopHard("max-reached"); return; }  // global backstop cap
  const answer = askExternalCheck();                   // external contract answered in-band now
  if (answer?.decision === "done") { stopHard("ai-stop"); return; }
  return {
    entries: [...e.entries, { type: "custom_message",
      customType: DECISION_MESSAGE_TYPE, content: checkText(), display: true, details: { exchangeId } }],
    continue: true,                                    // the continuation run IS the decision turn
  };
});
```

- The continuation run after a nudge ends → boundary fires again → countdown again → the retry-after-failed-check path UNIFIES with the normal nudge path (one loop, no special retry arming).
- The AI's answer machinery is unchanged: the continuation run is a decision turn — `tool_call` blocks all but `watchdog_decide`, the tool answers continue/done/wait_user, folding collapses the exchange.
- DELETED vs v3: the revival send on `agent_settled`, the `sendMessage(..., { triggerTurn: true })` nudge path, `waitingForIdle` re-arm machinery (the boundary only fires when the run truly ended — no "timer ran out while busy" race exists in-boundary).
- KEPT unchanged: decision cards, folding (`context` handler; 0.87 note: must move to `context_with_system` if it ever needs system messages), proactive-stop card+fold bookkeeping on `agent_settled`, tmux `PI_WATCHDOG_ON_STOP` exit-file, `/watchdog on` enabler, empty-streak warn, maxNudges budget.
- Status during countdown: render from inside the handler each tick. The session shows busy for the whole wait — accepted cost, documented above.
- Other plugins (goal-mode, verification-gate) keep the plain v3 self-gate: decide instantly at the boundary, no countdown. W's handler being last also gives the v3 cap behavior: it sees `e.continue === true` from earlier handlers and must count those toward the cap and skip its own nudge (never blind-return `continue: false` — that would veto legitimate continuations; at cap it returns `continue: false` deliberately).

### Implementation status (2026-12-16, pi-kit)

- **Watchdog honors prior continuations**: `policy.ts onBeforeSettle`, no-window path returns `undefined` when `event.continue` is already proposed — a check is never stacked on a turn another handler booked. Window closing stays unconditional (check closure precedes scheduled work). Composition tests: `packages/watchdog/tests/boundary-composition.test.ts` (both orders, booking survives, baseline nudge).
- **Stop payload carries `decision: "done" | "wait_user"`** (`publishStopped`; contracts `WatchdogStoppedPayload`) — the one narrow field that separates a real completion from a deliberate wait.
- **Verification-gate v3.2 (tmux-subagent)**: NO `agent_before_settle` registration. Check window tracked from public transcript artifacts via `message_start` (nudge opens; continuation/stopped/fold closes — same source as run-limit's freeze), so no `watchdog:state:query`/`watchdog:state` handshake and no registration-order dependency; a resumed session starts with no live window, which matches the watchdog's in-memory window. Settle = completion boundary by host semantics; gate stays silent on `event.aborted` and on a consumed `wait_user` stop. Done-refusal stays a `tool_call` interception (stopWatchdog's paneOnStop fires inside the tool call — a boundary gate is too late to stop it).
- **Contracts package is the wire-protocol leaf**: zero-dep constants + payload types (`pi-watchdog:*` message types, event names, payload shapes), imported as a REGULAR dependency by watchdog/run-limit/tmux-subagent. This amends the "deleted: contracts indirection" decision: that verdict holds for behavior imports (graceful absence), but wire NAMES in a zero-side-effect leaf break neither loading nor absence — and the standalone raw-TS load experiment passed on pi 1.9.0 (value + type imports via node_modules symlink; negative control errors cleanly).
- Still open: goal-mode migration remains dropped; pi-vcc still mirrors state. kitmux kitty-tab-sync de-mirrored (2026-12-27): it now derives finish/interrupted from `agent_settled`'s host-provided `aborted` flag and no longer consumes `watchdog:state` — see kitmux handover 20261227-kitty-tab-sync-demirror-run-limit-false-bell.md.

### v3 design (kept for the other plugins; 2b superseded by v3.1 above; V's part superseded by v3.2 gate design above)

1. **V (verification-gate) and goal-mode self-gate at the boundary.** Register `agent_before_settle`; own ledger + own maxSends budget decide:
   ```ts
   pi.on("agent_before_settle", (e, ctx) => {
     if (!iStillOweWork()) return;                      // own ledger decides
     if (myConsecutiveContinues >= myMaxSends) return;  // own budget
     myConsecutiveContinues++;
     return {
       entries: [...e.entries, { type: "custom_message",
         customType: "pi-verify:gap", content: myGapText(), display: true }],
       continue: true,   // in-band: the false "done" never reaches settle
     };
   });
   ```
   V absent → no handler → no veto. V's `tool_call` interception of edit/write stays as-is (in-run guard, unchanged).
2. **W (watchdog) = backstop only.** (a) Registered LAST (settings.json install order = handler order): counts consecutive boundary continuations; at cap (8, Claude-Code-style) returns `continue: false` — verified overrideable by later handlers. (b) On `agent_settled` (= chain dead) + outstanding obligation → revival send via `sendMessage(msg, { triggerTurn: true })`, wrapped in try/catch (#11955), own budget. (c) The one remaining timer lives here (pure-idle revival); ticker/pause/`holdUntil` machinery still deleted.
3. **Deleted**: rule 4's `refuseDone` import AND the contracts-package indirection debate; rule 2's fire-and-forget sends + gate-before-await dance; all 4 bus events; `event.answer`; `checkTurn`; kitmux mirrors + `hasRunOnce`/`interrupted` heuristics; run-limit's `pi-watchdog:*` sniffing.
4. **kitmux / run-limit**: derive state fresh (`isIdle()`/`hasPendingMessages()`) at read time; no stored cross-plugin flags.

### Implementation checklist

1. Upgrade to pi ≥0.87.1 (0.86.0 + 0.87.0 are the breaking releases; 0.86.1/0.87.1 patch-only).
2. Audit every `registerTool` for `parameters` schemas; audit `details` payloads for JSON-compatibility.
3. **Watchdog first (v3.1)**: rewrite the nudge path as the in-boundary countdown (§3 v3.1 design); delete the `sendMessage({ triggerTurn: true })` nudge, the `agent_settled` re-arm, and the revival-send plan. Keep decision turns, folding, cards, proactive-stop bookkeeping.
4. Migrate goal-mode / verification-gate to the plain v3 self-gate (`agent_before_settle`, decide instantly, own maxSends).
5. Add session-start cleanup to goal-mode (transcript-persistent prompt deltas).
6. Keep per-sender maxSends + W's global cap — pi has NO built-in continuation cap (docs delegate the guardrail to extensions; unconditional `continue: true` loops forever).

## 4. Hard Constraints for Future AI

- NEVER import another plugin's module statically (industry anti-pattern; breaks graceful absence). Cross-plugin policy = host-level boundary handlers, each self-gated.
- ALWAYS spread `e.entries` in a boundary result (`entries: [...e.entries, mine]`) — returning a fresh array when `buildContext` later throws wipes the WHOLE dispatch to no-continue.
- ALWAYS append a message entry when requesting continuation after a done-reply — bare `{ continue: true }` fails `canContinue` (context ends on assistant message) and silently does nothing.
- NEVER trust a timer's deadline as state: the callback must re-check the world before acting.
- NEVER store "finished"/"will-continue" as a broadcast boolean for others to mirror; derive fresh (`isIdle() && !hasPendingMessages()`) at read time.
- NEVER let correctness depend on extension load order; at most one-turn cost, then re-check.
- ALWAYS bound every "not done yet" path (per-sender maxSends + W's global cap registered last) — pi has no built-in cap; unbounded `continue: true` loops forever.
- NEVER await `pi.sendMessage`/`sendUserMessage` in settle handlers; and never rely on a second deferred settled action after one that can throw (#11955 unfixed).
- NEVER let a producer require a specific coordinator plugin to be installed (graceful absence is the acceptance test).
- A boundary handler MAY await (the host blocks the settle loop on it) — but then it owns its own cancellation: NEVER build the wait on `ctx.signal` (undefined at `agent_before_settle`; pi refuses to race handlers against abort, #6234); poll extension-owned state (terminal input, editor text) and keep the total wait bounded.
- NEVER return a nudge draft after a cancel race is lost — abort commits returned entries (only the `continue` is suppressed). Cancel BEFORE composing the result; host suppression is a backstop, not the cancel mechanism.
- NEVER use `ctx.isIdle()` as a cancel condition inside a boundary await — the session reads busy (`_isAgentRunActive`) until `_emitAgentSettled` in the `finally`.
