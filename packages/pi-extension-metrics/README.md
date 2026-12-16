# pi-extension-metrics

pi extension: an elapsed-time spinner plus one TPS/TTFT/cost summary line when the agent fully stops.

Trimmed migration of maplezzk's `pi-metrics` into pi-kit. Only the paths this setup actually runs were kept (`display: "on-stop"` default config). Dropped on purpose: the `live` per-turn display, the `/config:metrics` command and config writing, neuralwatt energy billing, and the i18n dependency — all user-facing strings are hardcoded English.

## What it does

- While working: the spinner shows the whole-run elapsed time (`⏱ 47s`), starting at your message and not resetting across turns (steer/followUp keeps the original start).
- Per turn: measures TPS, TTFT, stalls, tokens, and cost from the assistant stream and writes a `tps` session entry (persists across `/resume`, never enters the LLM context).
- At `agent_settled`: composes one summary line — run duration · since-load total · blended TPS · TTFT · in/out · stalls · $/M — rendered as a colored `[metrics]` block in the session area. Non-TUI modes fall back to plain `ui.notify` and stay otherwise silent.
- On `/resume` or branch switch: replays the newest persisted metric line with its original timestamp.

## Configuration

Optional `~/.pi/agent/extensions/pi-metrics/config.json`:

```json
{ "enabled": false }
```

A missing file means enabled. Unknown fields are ignored; a broken file warns on session start and metrics stay enabled.

## Checks

```bash
pnpm typecheck && pnpm check:biome && pnpm test   # from this directory
cd ../.. && pnpm knip
```
