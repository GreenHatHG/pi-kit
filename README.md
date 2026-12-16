# pi-kit

Personal pnpm workspace for my [pi](https://github.com/earendil-works/pi-coding-agent) extensions.

Each package under `packages/` stays independently installable (`pi install npm:...` or a git/local path). The workspace exists to share the `contracts` wire-protocol package, so cross-extension event names and payload shapes are checked at compile time instead of hand-copied strings.

- `packages/contracts` — zero-dependency constants + payload types for the shared wire protocol (watchdog transcript message types, bus event names); consumers import it as a regular dependency. The standalone raw-TS load experiment passed (a package importing contracts loads in pi 1.9.0).
- `docs/architecture.md` — layer map and hard boundary rules.
- `docs/migration-plan.md` — settled decisions and batch plan.

Packages migrate here one per batch: watchdog first, then goal-mode, then the rest.
