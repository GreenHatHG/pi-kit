---
created_at: 2026-11-18
updated_at: 2026-12-04
topic: pi-extension-module-graph-state
status: resolved
affected_modules: [packages/watchdog, demo/mini-watchdog, pi-extension-loader]
tags: [pi, extension, jiti, module-cache, globalThis, state-carrier, reload, watchdog]
---

# pi Extension State: Module Graph Splitting and the globalThis Carrier

## 1. Context & Problem

pi loads extension source via jiti with `moduleCache: false` (re-verified 2026-12-04: present in pi v0.87.1 `packages/coding-agent/src/core/extensions/loader.ts:497`, unchanged by the 0.85→0.87 upgrade; the line number is checkout-relative — 612 in the current worktree). Every factory run — startup, `/reload`, new session, second import path — compiles a FRESH instance of each extension file. Module-level mutable state is NOT shared across these instances. The watchdog's `state.ts` doc comment records the historical bug: the `watchdog_decide` tool closure wrote `decisionWindow` in one module graph while `onAgentSettled` in another read `null`, so decision cards, fold markers and continuations silently vanished. We built a teaching demo and tested whether plain `/reload` reproduces that split. It does not.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt**: demo "broken" extension kept state (open check + answer) in module scope; expected `/reload` to split tool-writes from settled-handler-reads across two live instances.
  - **Failure Reason**: NOT reproduced. Verified via session file (`2026-11-18T07-58-11-*.jsonl`, two `mini-wd:card` entries) and `/tmp/pi-mini-watchdog.log` (`[store#0c34]` wrote card 1, then `[store#a518]` wrote card 2 after reload): pi swaps tool registrations and event handlers TOGETHER per factory run, so each exchange runs inside ONE instance. Different `[store#xxxx]` ids across reloads prove fresh compilation per load, NOT mixed instances within one exchange.
- **Attempt**: `renderCall: () => null` / `renderResult: () => null` in a `pi.registerTool` definition with `renderShell: "self"`.
  - **Failure Reason**: pi's TUI calls `render()` on the returned value; null crashes the whole process with `TypeError: Cannot read properties of null (reading 'render')` via `MouseRegion.render` → `ToolExecutionComponent.render`. Exit: `pi exiting due to uncaughtException`.
- **Attempt**: explaining the historical watchdog bug as "GC / memory leak" or claiming cleanup-before-reload would fix it.
  - **Failure Reason**: GC is correct behavior — the old graph was reachable on purpose (live timers, registered callbacks); freeing it would DELETE state, not merge it. The bug class is identity (two live graphs, split state), not lifetime. Cleanup (`teardown` on `session_shutdown`) is memory hygiene; sharing is correctness. Both are needed.
- **Attempt**: trusting module-scope singletons for any state shared between a tool `execute()` and an event hook.
  - **Failure Reason**: jiti `moduleCache: false` breaks the Node "one file = one instance" rule by design (hot reload requires fresh code). Any cross-callback state needs a carrier outside module scope.

## 3. Decision & Verified Solution

- **Chosen Approach**: keep all shared mutable state on a `globalThis` carrier keyed by a unique string, reset per session. `globalThis` is process-wide, so every module graph meets in the same object regardless of how jiti instantiates files. This is correct even IF a mixed generation ever occurs, which is why the watchdog uses it despite plain `/reload` currently staying coherent.
- **Key Changes**:
  - `packages/watchdog/src/state.ts` — `STATE_KEY = "__piWatchdogState"`, lazy `globals()` accessor, `resetGlobalsForNewSession()` (called by the factory in `watchdog.ts` per session; also used by tests after `vi.resetModules()`), `state` exposed as a `Proxy` forwarding to `globals().state`.
  - `demo/mini-watchdog/{broken,fixed}/` — teaching demo: countdown (`/mwdemo`) → check message via `pi.sendMessage({customType, triggerTurn: true, deliverAs: "steer"})` → `mini_decide` tool → card via `pi.appendEntry` on `agent_settled`. `broken/` uses module scope (reproduces fresh-instance-per-load only); `fixed/` uses the carrier. Log evidence to `/tmp/pi-mini-watchdog.log` (file writes need no ctx, so a stale graph still logs).
  - `demo/mini-watchdog/README.md` — scopes claims honestly: verified (fresh instance per factory run; coherent swap) vs. not reproduced (mixed-instance-per-exchange).
- **Minimal Code / Command Reference**:
  ```typescript
  const KEY = "__piWatchdogState";
  function globals(): WatchdogGlobals {
    const carrier = globalThis as typeof globalThis & { [KEY]?: WatchdogGlobals };
    if (!carrier[KEY]) carrier[KEY] = { /* fresh fields */ };
    return carrier[KEY];
  }
  export function resetGlobalsForNewSession() { /* restore every field to fresh values */ }
  // Tool render hooks MUST return a component, never null:
  renderCall: () => new Text("", 0, 0),
  ```

## 4. Hard Constraints for Future AI

- NEVER claim plain `/reload` deterministically splits extension state across module graphs — current pi swaps registrations coherently; the historical watchdog bug needs a mixed-instance window (old tool object or old timer surviving into a new graph's exchange) that has NOT been reproduced or located in pi's dispatch path.
- ALWAYS put extension state shared between a tool callback and an event hook on a `globalThis` carrier; NEVER in module scope.
- ALWAYS reset the carrier when the factory runs for a new session (pi re-runs the factory but the carrier outlives it), and stop timers/listeners on `session_shutdown` so old graphs can be garbage collected.
- NEVER return `null` from `renderCall`/`renderResult` in a pi tool definition — return `new Text("", 0, 0)`; null crashes the TUI with an uncaughtException.
- Do not run `qmd update` / `qmd embed`; index updates belong to the user.
