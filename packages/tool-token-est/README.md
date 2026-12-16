# pi-kit-tool-token-est

A [Pi Coding Agent](https://pi.dev) extension that shows the **estimated token count** and the **number of characters returned** for every tool result, directly in the TUI.

After a tool call the transcript gets a small tinted block:

```
read package.json
...file content...
[tool result] ~1.2k tokens · 4,831 chars
```

The block is composed at render time and matched to Pi's extension-message styling, so the stored entry stays plain text and rebuilds correctly after resume.

## What it measures

- **chars** — total characters of the text content returned by the tool.
 - **tokens** — text is counted with OpenAI's `o200k_base` tokenizer (`js-tiktoken`); image blocks are still charged 4800 chars / 4 = 1200 tokens each, matching Pi's compaction accounting.
- **images** — image blocks are listed separately when present.

## How it works

The extension does **not** touch tool definitions or renderers. Instead:

1. On `turn_end` — the first point where the whole turn, including every tool result, has been persisted — it appends one tiny custom session entry per tool result via `pi.appendEntry()`.
2. `pi.registerEntryRenderer()` renders each entry as a `customMessageBg` block with the `[tool result]` label and stats body.

Because it works off the final tool result messages, it covers **every** tool, including custom/extension tools. `appendEntry` data is TUI-only and never part of the LLM context.

## Install

From a local checkout:

```bash
pi install /path/to/pi-kit/packages/tool-token-est
```

Or try it without installing:

```bash
pi -e /path/to/pi-kit/packages/tool-token-est/src/index.ts
```

## Development

Part of the `pi-kit` pnpm workspace. From the repo root:

```bash
pnpm install
cd packages/tool-token-est
pnpm test        # vitest: measurement/formatting helpers + extension event/renderer wiring
pnpm typecheck   # tsc --noEmit (strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes)
pnpm check:biome # lint + format
```

The tests cover the measurement/formatting helpers and the extension event/renderer wiring.

## Trade-offs

Compared with wrapping each tool's `renderResult` (which attaches the stats inside the tool row), the entry-based approach:

- ✅ works for all tools, including custom ones (Pi does not expose custom tool definitions to extensions);
- ✅ leaves tool definitions and renderers completely untouched;
- ✅ persists the stats in the session, so they are still shown after a resume;
- ⚠️ renders as a separate transcript block, so it sits slightly below the tool row (with one blank spacer line);
- ⚠️ when a single assistant message calls several tools, all tool rows are already in the transcript before any result arrives, so the stats lines appear grouped after the rows instead of one under each row;
- ⚠️ adds one small session entry per tool result.

Token counts are estimates based on character count (the same heuristic Pi uses internally for context accounting).
