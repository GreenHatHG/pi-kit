---
created_at: 2026-12-27
updated_at: 2026-12-27
topic: kitty-tab-sync-demirror-run-limit-false-bell
status: resolved
affected_modules: [kitmux/kitty-tab-sync.ts, packages/run-limit (read-only), packages/watchdog (read-only)]
tags: [kitmux, kitty-tab-sync, run-limit, watchdog, agent_settled, aborted, false-completion, bell, de-mirror]
---

# kitty-tab-sync de-mirror: aborted settle is not a finish (run-limit false ✅/bell)

## 1. Context & Problem

When the run-limit fuse fired at 30 minutes (overrun), the kitty tab / tmux window bar showed ✅ and rang the completion BEL — but the run was NOT finished. The sequence: run-limit aborts the run → `agent_settled` fires → kitty-tab-sync marked "done" (no known rerun) → ✅ + BEL → only then did run-limit's deferred steer (`sendMessage(triggerTurn: true)`) start the re-examine run. The user watching tmux completion status was lied to: the "completion" cue was just the timeout notification.

The watchdog case did not show this bug, because watchdog broadcast `watchdog:state` and kitty-tab-sync mirrored it (`watchdogActive`/`watchdogInterrupted`/`hasRunOnce`) to suppress early ✅.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt**: new `run-limit:steer` broadcast event (`{pending: true/false}`) mirrored by kitty-tab-sync to keep ⏳ during the abort→steer gap.
  - **Failure Reason**: violates the project's own hard constraint in the watchdog cross-plugin coordination redesign doc — "NEVER store 'finished'/'will-continue' as a broadcast boolean for others to mirror; derive fresh at read time". It would add a second mirrored flag of the exact kind the redesign removed (k8s `observedGeneration` lesson: a stored flag written by another component lies when that component dies/reloads).
- **Assumption (was wrong)**: post-v3.1, kitty still needed `watchdog:state` to know "the watchdog will rerun after this settle".
  - **Failure Reason**: v3.1 moved the watchdog countdown INSIDE `agent_before_settle` (in-band, host blocks the settle loop). `agent_settled` now fires only when the continuation chain is dead. During the countdown the session never settles, so kitty's ⏳ (from `agentRunning`) persists on its own. The mirror solved a state that no longer exists.
- **Gotcha**: without the mirror, a no-watchdog Esc interrupt ALSO falsely rang the bell — the old "Esc does not ring" comment only held when watchdog was installed to broadcast `interrupted: true`.

## 3. Decision & Verified Solution

- **Chosen Approach**: derive the finish decision from host facts only. `agent_settled` carries an `aborted` field (same fact watchdog's own `onAgentSettled` reads; same underlying signal as its `interrupted` flag — newest assistant row `stopReason === "aborted"`). An aborted settle is an interruption, not a finish: no ✅, no BEL.
- **Key Changes** (kitmux/kitty-tab-sync.ts only; run-limit and watchdog untouched):
  - Deleted the `watchdog:state` listener, the `watchdog:state:query` emit, and `watchdogActive`/`watchdogInterrupted`/`hasRunOnce`.
  - Added `lastAborted`: set from `event.aborted` in `agent_settled`, cleared on `agent_start`.
  - `running = !pausedByPrompt && agentRunning`; `done = !running && !pausedByPrompt && !quitting && !suppressDone && !lastAborted`.
- **Minimal Code Reference**:
  ```ts
  pi.on("agent_settled", async (event) => {
      agentRunning = false;
      lastAborted = event?.aborted === true; // interruption, not a finish
      applyEffectiveState();
  });
  // agent_start clears lastAborted
  ```
- **Behavior after fix**: run-limit fuse → abort → no ✅ / no bell (brief no-marker gap) → steer's `triggerTurn` → `agent_start` → ⏳ → real completion → ✅ + bell. If the steer is dropped (#11955 silent-drop hazard), the pane stays honestly marker-less until the next user message.

## 4. Hard Constraints for Future AI

- NEVER add a new cross-plugin broadcast boolean for "will rerun / not finished" state; derive from host-provided event fields (`agent_settled.aborted`, `isIdle()`, `hasPendingMessages()`) at read time.
- NEVER treat `agent_settled` with `aborted: true` as a completion — no ✅, no BEL, regardless of which plugin aborted the run (Esc, run-limit fuse, session replacement).
- NEVER rely on `watchdog:state`'s `running` to detect "rerun pending after settle": since v3.1 the countdown blocks in `agent_before_settle`, so a pending rerun never spans a settle.
- ALWAYS clear an aborted marker on the next `agent_start`; a stale interruption flag would suppress the next legitimate ✅.
