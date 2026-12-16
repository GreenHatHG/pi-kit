# pi-extension-doubao-translate

pi package: auto-translate assistant replies to Chinese via the doubao server.

- Only the final prose reply is translated (last text block of a tool-call-free assistant message; `watchdog_decide` rides along).
- `/zh` toggles display: off = original only, on = original + Chinese below. State persists in `~/.pi/agent/cache/doubao-translate-state.json`.
- `/translate` manually (re-)translates the latest assistant reply and turns display on; retries previously failed translations.
- Fenced code blocks are excluded from translation; tables are translated cell-by-cell and appended below the original.
- Transport: unix-socket tunnel in `/tmp` (VPS) or direct TCP `127.0.0.1:8765` (Mac). A failed translation polls `/health` every 5s and retries once when the tunnel is back.

## Install

Add to `packages` in `~/.pi/agent/settings.json`:

```json
"../../Projects/pi-kit/packages/doubao-translate"
```
