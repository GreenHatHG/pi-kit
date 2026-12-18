# pi-kit-metrics

pi extension: an elapsed-time spinner plus one TPS/TTFT/cost summary line when the agent fully stops.

Trimmed migration of maplezzk's `pi-metrics` into pi-kit. Only the paths this setup actually runs were kept (`display: "on-stop"` default config). Dropped on purpose: the `live` per-turn display, the `/config:metrics` command and config writing, neuralwatt energy billing, and the i18n dependency — all user-facing strings are hardcoded English.

## What it does

- While working: the spinner shows the whole-run elapsed time (`⏱ 47s`), starting at your message and not resetting across turns (steer/followUp keeps the original start).
- Per turn: measures TPS, TTFT, stalls, tokens, and cost from the assistant stream and writes a `tps` session entry (persists across `/resume`, never enters the LLM context).
- At `agent_settled`: composes one summary line — run duration · since-load total · blended TPS · TTFT · in/out · stalls · $/M — rendered as a colored `[metrics]` block in the session area. With UI support outside TUI mode, it uses `ui.notify`. When `ctx.hasUI` is false, it skips summary notices; per-turn `tps` entries are still saved.
- On `/resume` or branch switch: replays the newest persisted metric line with its original timestamp.

## Reading the summary

- The local timestamp marks settlement. It includes the date on the first line, after resume or a branch switch, and when the day changes; later same-day lines show only the time.
- `⏱` is the whole-run elapsed time shown by the spinner, from input to settlement.
- `since load` sums settled run durations in memory and excludes idle time between runs. It resets on reload or session start (including resume/new), but survives `/tree` branch switches. An unfinished run is not added to this total before settlement.
- TPS is usable output tokens divided by the sum of their generation times, not a simple average of turn rates. Turns without a usable TPS sample are left out of this rate.
- TTFT is the first measurable time to the first token in the run. `in` and `out` sum token counts over all turns. `stall` appears only when recorded stall time is positive.
- `$/M` is the recorded per-turn cost total per million total tokens. Missing cost data can hide it. This trimmed package does not listen for Neuralwatt or late billing corrections.

Before enabling metrics, remove a standalone `npm:@monotykamary/pi-tps` entry from pi settings if present. Loading both can create duplicate `tps` entries and notices. This is a setup instruction; this documentation change does not edit settings.

See the [current migration note](../../docs/ai-context/handovers/pi-extension-metrics/20261216-pi-extension-metrics-migration.md) and [historical docs and release history](../../docs/ai-context/archive/metrics/INDEX.md). Old live-mode, config-command, localization, and billing instructions in that archive do not apply to this trimmed package.

## Configuration

Shared `piKit` section in settings.json:

```json
{ "piKit": { "metrics": { "enabled": false } } }
```

The legacy `~/.pi/agent/extensions/pi-metrics/config.json` still works when `piKit.metrics` is
absent — the session shows a deprecation notice telling you to move the key; a malformed legacy
file warns and metrics stay enabled. Once the `piKit.metrics` subsection exists, the file is
ignored.

## Checks

```bash
pnpm typecheck && pnpm check:biome && pnpm test   # from this directory
cd ../.. && pnpm knip
```
