---
created_at: 2026-12-30
updated_at: 2026-12-30
topic: tmux-subagent-auto-verification-before-settle
status: pending
affected_modules: [tmux-subagent, kitmux]
tags: [verification, agent_before_settle, agent_settled, bell, tmux]
---

# Automatic Verification Must Finish Before Completion Bell

## 1. Context & Problem

Automatic verification used to start from `agent_settled`. kitty-tab-sync treated that settle as completion and rang before the verification follow-up ran. The required order is: start verifier, wait for it, hand its result to the main agent, then allow the final `agent_settled` and bell.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)
- **Attempt**: Send the verification request with `sendUserMessage()` from `agent_settled`.
  - **Failure Reason**: `agent_settled` already means the run chain ended. kitty can mark completion and ring before the follow-up starts.
- **Attempt**: Store automatic state only in the normal verifier/verdict ledger fields.
  - **Failure Reason**: `applyLedger(verdict)` clears verifier fields. That does not prove the main agent received or processed the result.
- **Attempt**: Trust a report with `VERDICT: PASS` without checking the verifier exit file.
  - **Failure Reason**: A nonzero verifier exit can coexist with a stale or invalid report. Never record it as PASS.
- **Attempt**: Keep returning the same automatic request forever when the model does not start the tool.
  - **Failure Reason**: This can create an unbounded before-settle continuation loop. Bound repeated requests and hand off an explicit failure.
- **Attempt**: Check only that `result.md` exists.
  - **Failure Reason**: Missing/unreadable files can throw, and an incomplete report is not a verdict. Catch read errors and require a complete report plus details.

## 3. Decision & Verified Solution
- **Chosen Approach**: Track automatic verification follow-through as separate ledger state. Use `agent_before_settle` to append a custom-message continuation. The boundary returns immediately; the main agent runs the existing `tmux wait-for` command. After verifier exit, hand the result or a clear failure to the main agent before allowing a later settle. Manual verification remains unchanged. kitty-tab-sync remains unchanged.
- **Key Changes**:
  - `packages/tmux-subagent/src/session/verification-gate.ts`: add replayable automatic phases (`requested`, `running`, `handoff`), use before-settle continuations, bound repeated prompts/waits, check report and exit status, and hand off failure without looping.
  - `packages/tmux-subagent/src/tools/verification.ts`: pass the actual exit path, wait channel, and existing launch guidance into the gate when an automatic verifier starts.
  - `packages/tmux-subagent/tests/verification-gate-coordination.test.ts`: model boundary continuation and assert handoff/failure behavior.
- **Verified**: Package tests passed (146/146); typecheck passed; Biome check passed with an informational CLI/schema mismatch (CLI 2.6.7, schema 2.6.10). Independent verification was PARTIAL because no live Pi/tmux test confirmed bell timing. A later independent check found and prompted fixes for infinite unstarted-request retries and nonzero-exit PASS handling; final package checks passed again. Do not claim real runtime timing is verified.
- **Minimal Code / Command Reference**:
  ```ts
  return {
    entries: [...event.entries, { type: "custom_message", customType, content, display: true }],
    continue: true,
  };
  // In the next boundary, inspect the actual exit file and hand off the report or failure.
  ```

## 4. Hard Constraints for Future AI
- NEVER start automatic verification from `agent_settled`; use `agent_before_settle` so intermediate work cannot ring as finished.
- NEVER block or await tmux inside the boundary. Return the real captured wait guidance to the main agent.
- NEVER treat a report verdict as proof that the main agent processed the result.
- NEVER treat a nonzero verifier exit as PASS, or leave missing reports in an endless continuation loop.
- ALWAYS keep manual verification outside the automatic lifecycle and preserve watchdog check-window behavior.
- ALWAYS validate actual bell timing in a real Pi + tmux session before claiming runtime verification.
