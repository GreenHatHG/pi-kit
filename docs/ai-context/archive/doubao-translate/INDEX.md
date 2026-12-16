# Doubao-translate historical documents

Historical reference only. The [current README](../../../../packages/doubao-translate/README.md) and [current migration note](../../handovers/doubao-translate/20261216-doubao-translate-migration.md) take priority.

Original root: `/Users/jooooody/Projects/pi-extension-doubao-translate/docs/ai-context/handovers/`. Each file below keeps its original basename and bytes; its source path is that root plus its basename.

| Archived file | Topic |
| --- | --- |
| [20261106-doubao-single-request-batching.md](20261106-doubao-single-request-batching.md) | Marker batching, AI channel, request cap, and table merging |
| [20261110-translate-force-bypass-gates.md](20261110-translate-force-bypass-gates.md) | Manual force mode and automatic skip status |
| [20261110-watchdog-toolcall-blocks-final-text.md](20261110-watchdog-toolcall-blocks-final-text.md) | Translation's control-plane tool-call exemption |
| [20261208-translate-tree-leaf-path-selection.md](20261208-translate-tree-leaf-path-selection.md) | Visible-path selection after branch navigation |
| [20261213-translated-ordered-list-numbering.md](20261213-translated-ordered-list-numbering.md) | Same-indent list matching and delimiter switching |

Old `src/index.ts` references describe the former single-file implementation. The batching history includes reversed no-retry rules; current bounded retries and cap-sized batches take priority over the old “one request” title. Manual force mode bypasses reply gates, not the request size cap. Old test commands and recorded production results are historical, not fresh verification.

The watchdog-named handover records a translation bug. It is not watchdog learning material; watchdog learning notes, diagrams, and generator scripts are excluded from this migration.
