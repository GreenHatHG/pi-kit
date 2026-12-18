# pi-kit-run-limit

pi extension: interrupts an over-long exchange with one steer message that forces the AI to re-examine its hypothesis or wrap up.

## Why

Coding agents fail slow: a debugging exchange can grind for 30–80 minutes after the root cause is already known, burning the time on endless "verify the verification". Evidence from real sessions: exchange durations sit at p90 ≈ 12–19 min, max 77 min. The fuse sits at 30 minutes of net work: work-time counting already excludes network waits and idle, but relaxed stall rules plus slow public-site models justify the headroom, and it still catches the 60–80 min runaways.

## What it does

- Tracks each exchange (a real user message → all the work it spawned) with a **work-time fuse**: only time the LLM or tools actually spend counts.
  - Model streaming (thinking, text, tool-call generation): counted via span between consecutive stream deltas; network stalls (gaps > 60s) and TTFT are **not** counted.
  - Tool execution, including shell command waits: counted wall time start→end.
  - Idle time between turns: not counted.
- When accumulated work time passes `maxrun` minutes, sends **one** steer message:
  - abort the current run; the steer is queued and delivered after the run settles (via `agent_settled` + `triggerTurn`), so it starts a fresh run instead of dying inside the aborting one,
  - text forces a checkpoint: state the current root-cause hypothesis (file:line) + the single cheapest test, wrap up if done, and never start a new line of investigation without stating why.
- Fires at most twice per exchange. Only a new real user message resets the clock.

### How work time is counted

The client sees when stream deltas arrive. It cannot tell how much of each gap came from model generation, buffering, or the network. The 60s cutoff is a counting rule, not proof of a network failure.

- `workMs` holds confirmed work. `pendingMs` holds time since the latest stream delta until another delta or the stream end confirms it.
- A 1s timer updates pending time and checks confirmed work. Pending stream time can appear in the status but cannot fire the fuse. Once the timer sees a stream gap over 60s, it clears pending time.
- TTFT and idle time do not count. Open tools count while they run, so a hung tool can still trip the fuse.
- Delegation calls and `tmux wait-for` waits are excluded. Watchdog check turns freeze counting without resetting the exchange budget.

The default budget is 30 minutes of confirmed work. Older timing rules and research proposals are kept in the [historical archive](../../docs/ai-context/archive/run-limit/INDEX.md); this README and the [current knowledge map](../../docs/ai-context/handovers/run-limit/20261213-comment-cleanup-knowledge-map.md) describe current behavior.

### Repeated-identical-call breaker

A third tripwire for a third failure mode: the model makes the SAME tool call over and over and
gets the same output every time (real case: 13 consecutive `get_search_content` calls with
identical args and byte-identical results, 7 minutes wasted — its thinking stayed varied, so the
thinking-loop breaker could not see it).

- Fires when one `(tool name + canonically identical arguments)` call repeats **4 times
  consecutively AND all results are byte-identical**. Identical **error** results fire one
  call earlier (3): every identical-error run >= 3 in the corpus was a pure retry loop.
- The identical-result requirement is calibrated, not cosmetic: identical args with differing
  results are legitimate exploration (one real session re-ran the same bash command 18x while
  its output evolved). Result identity kills every such false positive.
- Calibrated on the full local session corpus (2,380 sessions / ~947 MB, streaming scan):
  healthy per-session max identical run p99 = 3; every identical-result run >= 4 was a genuine
  stuck loop (7/7 manually inspected, zero false positives).
- Watchdog control tools (`stop_watchdog`, `watchdog_decide`) repeat by design and are
  excluded (they alone account for 21/31 corpus false positives at N=3, max by-design run 45).
- Parallel duplicate calls inside ONE assistant message count as a single decision, never as
  repeats. Delegation calls (`spawn_sub` etc. and the `tmux wait-for` wait) are excluded.
- Own latch once per exchange, reset on a real user message — same shape as `maxrep`.
  `maxcall=0` disables it.

### Stuck-thinking-loop breaker

A second, faster tripwire for a different failure mode: the model stuck repeating the same
sentences inside one giant thinking stream (observed: 97k chars / ~40 min of pure loop). The
work-time fuse cannot help there — a single unbroken stream trips it only after `maxrun` minutes.

- Watches `thinking_delta` text per assistant message. Splits it into sentence chunks, normalizes
  them (lowercase, punctuation/whitespace stripped), counts repeats of the most frequent chunk.
- Chunks need ≥ 12 normalized chars and ≥ 3 words of ≥ 3 letters (or a CJK run of ≥ 6 chars).
  The word floor keeps key:value enumerations ("recruiting: true" × 49 during API-error retry
  storms — 13 real false positives) out.
- When one chunk repeats `maxrep` times (default 6), aborts the stream immediately and sends a
  loop-break steer (same checkpoint pattern as the overrun).
- Calibrated on ~11.5k real thinking blocks from this user's sessions: healthy p99 = 3 repeats,
  every observed true loop sat at ≥ 6, zero false positives on the full corpus. Fires ~6–14k
  chars into a loop (median), i.e. minutes instead of tens of minutes.
- Has its own once-per-exchange latch, independent of the work-time fuse. `maxrep=0` disables
  it; a real user message re-arms it.
- Composes with `pi-watchdog`: it sends only a plain steer message (delivered after the aborted run settles, via `agent_settled` + `triggerTurn`), touches no watchdog state, owns no persistent status line (it shows `⏱ 12m/30m` only while a run is live).
  - If the watchdog is installed, its decision windows are **excluded from work time** (frozen, never reset): from a `pi-watchdog:nudge` until the matching `continuation`/`stopped`/`fold`, neither stream nor tool time counts — the check turn is watchdog overhead, not task work. Without the watchdog, nothing changes.

## Config

Settings.json, shared `piKit` section (global `~/.pi/agent/settings.json` or project
`.pi/settings.json`; the project overrides matching keys):

```json
{
  "piKit": {
    "runlimit": {
      "maxrunMinutes": 30,
      "maxrep": 6,
      "maxcall": 4,
      "message": "focus on the diff"
    }
  }
}
```

Keys: `maxrunMinutes` (whole minutes, `0` disables), `maxrep` (stuck-thinking-loop threshold,
`0` disables), `maxcall` (repeated-identical-call threshold, `0` disables), `message` (extra
order glued after the fixed trigger line). Missing or wrong-typed fields fall back per field —
a broken key can only weaken a limit back to its default, never disable the guard.

The old `PI_RUN_LIMIT` env var is gone (pi-kit config is unified in `piKit`); the pre-migration
package keeps its own env parsing.

Daily driver together with the watchdog:

```
PI_WATCHDOG="timeout=5 mode=keep" PI_RUN_LIMIT="maxrun=30"
```

## Install

```
pi install ~/Projects/pi-kit/packages/run-limit
```

## Tests

```
pnpm test        # vitest
pnpm typecheck   # tsc --noEmit
pnpm check:biome
```
