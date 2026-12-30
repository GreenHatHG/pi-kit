---
created_at: 2026-12-30
updated_at: 2026-12-30
topic: verification-project-level-disable
status: resolved
affected_modules: [tmux-subagent, kit-config, contracts]
tags: [verification, settings, project-trust, setActiveTools, session-scope]
---

# Project-level verification disable via one switch

## 1. Context & Problem

The user wanted per-project control over the `verification` tool: in some folders no auto-verify nag, in others the tool gone entirely. Config previously lived only in the GLOBAL `settings.json` (`piKit.tmuxsubagent.verificationEnabled`, gate only — the tool stayed callable), and the kit-config reader deliberately ignored project settings.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt (rejected): a mode enum (`full/manual/off`) plus a second boolean (`verificationToolEnabled`).**
  - **Failure Reason**: user called it overcomplicated; two overlapping booleans allow contradictory combos. One boolean, one meaning won.
- **Attempt (rejected): raw-read `<project>/.pi/settings.json` with readFileSync at factory time.**
  - **Failure Reason**: bypasses pi's project-trust mechanism (untrusted projects must yield empty project settings); `process.cwd()` is not guaranteed to be the project dir. See `docs/ai-context/handovers/watchdog/20261218-pi-retry-coexistence-onerror-policy.md`: untrusted project ⇒ `getSettings()` sees NO piKit section at all (headless `pi -p` in /tmp never trusts).
- **Gotcha: `pi.getSettings()` throws while extension factories run** — it is only callable from event handlers (e.g. `session_start`). Registration-time decisions cannot see merged settings.
- **Gotcha: `hiddenByUs` reset bug** — resetting the "we hid this tool" flag at every `session_start` broke re-enabling: `/verification on` only re-activates a tool this module hid, and the reset erased that memory. The flag means "the current inactive state is ours"; never reset it on session boundaries.
- **Gotcha: `setActiveTools` semantics** — it replaces the whole active list; "unknown and hidden tools are ignored"; codemode/deferred tools stay callable via codemode; changes land on the next agent turn. Deactivating a tool of the restored loadout also drops its pending set, so a session_start deactivation is stable.
- **Known cosmetic edge (accepted, no fix)**: `/verification off --global` in a project whose settings say `true` prints "verification off globally" while the session stays on via the project scope (footer correctly shows `(project)`). No acceptance criterion covers that notice; the footer is the source of truth.

## 3. Decision & Verified Solution

- **Chosen Approach**: keep the single boolean `piKit.tmuxsubagent.verificationEnabled`. `false` = verification off as a whole: gate inert AND the tool deactivated (not exposed to the model). Precedence: `/verification` session override > trusted project `.pi/settings.json` > global settings.json. The `/verification` command stays registered even when off, as the re-enable path.
- **Key Changes**:
  - `packages/tmux-subagent/src/core/config.ts`: new `projectVerificationEnabled` module state + `setProjectVerification()`; `resolveVerification()` precedence `session ?? project ?? global`; `scope` is now `"session" | "project" | "global"`.
  - `packages/tmux-subagent/src/tools/verification-settings.ts`: `session_start` reads `pi.getSettings()` (merged, trust-respecting) into the project state, then aligns tool visibility via `getActiveTools()/setActiveTools()`; the command handler reconciles visibility after every toggle; `hiddenByUs` ensures "on" never resurrects a tool hidden by CLI flags or other extensions.
  - Comments updated in `packages/contracts/src/config.ts` and `packages/kit-config/src/index.ts` (kit-config itself unchanged: the merged-settings read lives in tmux-subagent, not the shared reader).
- **Verified**: adversarial verifier verdict PASS — 142/142 tests, `tsc --noEmit` clean, plus 11 end-to-end probes against the real pi runtime, including project-trust (untrusted project ⇒ merged settings have no piKit section) and CLI `--exclude-tools` interplay. Note: `packages/contracts` has no package scripts; its typecheck runs via tmux-subagent's, which imports it.
- **Minimal Code / Command Reference**:
  ```ts
  // session_start: capture merged value once per session, then align visibility
  setProjectVerification(readMergedVerification(pi));
  reconcileToolVisibility(pi); // setActiveTools(minus|plus "verification") per resolveVerification().enabled
  ```

## 4. Hard Constraints for Future AI

- NEVER read `<project>/.pi/settings.json` directly; go through `pi.getSettings()` in an event handler so project trust is respected.
- NEVER let the gate demand a tool that is not exposed: gate and tool visibility must both key off `resolveVerification().enabled`.
- ALWAYS keep `/verification` registered even when verification is off — it is the only re-enable path.
- NEVER introduce a second verification switch key; one boolean, three scopes.
- `/verification on` may only re-activate the tool if this module was the one that hid it (`hiddenByUs`).
