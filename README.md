# pi-kit

Personal pnpm workspace for my [pi](https://github.com/earendil-works/pi-coding-agent) extensions.

Each package under `packages/` stays independently installable (`pi install npm:...` or a git/local path). The workspace exists to share a types-only `contracts` package at dev time, so cross-extension events are compile-time checked instead of string-guessed.

- `packages/contracts` — types-only, devDependency + `import type` in consumers; workspace-internal until the standalone raw-TS loading experiment passes.
- `docs/architecture.md` — layer map and hard boundary rules.
- `docs/migration-plan.md` — settled decisions and batch plan.

Packages migrate here one per batch: watchdog first, then goal-mode, then the rest.
