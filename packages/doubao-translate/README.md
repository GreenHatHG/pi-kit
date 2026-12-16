# pi-kit-doubao-translate

pi package: auto-translate assistant replies to Chinese via the doubao server.

- Automatic translation uses only the final prose reply (last text block of an assistant message without real tool calls; `watchdog_decide` is allowed). Manual `/translate` can also translate the last text block of a tool-call message.
- `/zh` toggles display: off = original only, on = original + Chinese below. State persists in `~/.pi/agent/cache/doubao-translate-state.json`.
- `/translate` manually (re-)translates the latest assistant reply and turns display on; retries previously failed translations.
- Fenced code blocks are excluded from translation; tables are translated cell-by-cell and appended below the original.
- Transport: unix-socket tunnel in `/tmp` (VPS) or direct TCP `127.0.0.1:8765` (Mac). A failed translation polls `/health` every 5s and retries once when the tunnel is back.

## Reply selection and rendering

- `/translate` selects the latest assistant text on the visible root-to-leaf path with `buildContextEntries()`. `/zh` backfill uses the same path and checks the last 20 eligible replies. A whole-file `getEntries()` scan can select an abandoned branch after `/tree`.
- `/tree` does not replay `message_end` for old messages. Use `/translate` for an untranslated reply after navigation. The manual path bypasses length, CJK, duplicate, and tool-call gates; automatic translation and `/zh` backfill keep their gates.
- If a request succeeds but no translation appears, check which reply was sent before blaming transport. Success on an abandoned branch is invisible on the current path.
- Translated list markers are compared with the original list at the same indentation. A nested bullet must not hide its parent ordered list. Switching `1.` to `1)` (or changing the bullet) keeps the translated list separate, so numbering starts again.

## Translation service

Requests use the AI channel with `service: "1"`; the machine channel is not a substitute. The marked translation text in each request is capped at 9000 characters. Missing marker segments are retried within the existing limits. Table cell translations from separate batches must be merged, not overwritten. The client timeout is 300s; a successful `/health` check does not prove `/translate` will work.

See the [current migration and design note](../../docs/ai-context/handovers/doubao-translate/20261216-doubao-translate-migration.md) and [original historical handovers](../../docs/ai-context/archive/doubao-translate/INDEX.md).

## Install

Add to `packages` in `~/.pi/agent/settings.json`:

```json
"../../Projects/pi-kit/packages/doubao-translate"
```
