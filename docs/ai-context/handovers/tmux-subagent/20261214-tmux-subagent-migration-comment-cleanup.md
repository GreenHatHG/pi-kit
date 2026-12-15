---
created_at: 2026-12-14
updated_at: 2026-12-14
topic: tmux-subagent-migration-comment-cleanup
status: resolved
affected_modules: [packages/tmux-subagent, packages/watchdog, packages/bash-guard, docs]
tags: [tmux-subagent, migration, comments, landmines, vitest, knip, biome, real-pi, batch-path, watchdog-absent, env-inheritance, cli-flags, pane-contract]
---

# tmux-subagent migration into pi-kit: code checks, comment policy, real-pi verification

## 1. Context & Problem

Batch 5+ of `docs/migration-plan.md`: re-home `~/Projects/pi-extension-tmux-subagent` into
`packages/tmux-subagent`, behavior unchanged (32 src modules / 4,333 lines, 11 test files / 1,402 lines).
Same three
steps the watchdog migration used: strict-flag + lint cleanup, landmines-only comment pass, then a real
pi 1.9.0 run. Nothing here changes runtime behavior.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)

- **Attempt**: copy the watchdog package config set and expect the `TUI` types to line up.
  - **Failure Reason**: `@earendil-works/pi-tui` as a bare `peerDependencies: "*"` resolved to the
    workspace-hoisted **0.85.1** (from `packages/watchdog` devDependencies), while
    `@earendil-works/pi-coding-agent@1.5.2` depends on **pi-tui 1.5.2**. `ui/agent-widget.ts` failed with
    `TS2739 ... missing queryTerminalBackgroundColor, queryTerminalColorScheme`. Fix: an explicit
    devDependency `"@earendil-works/pi-tui": "^1.5.2"`.
- **Attempt**: keep `bun test` for a migrated package.
  - **Failure Reason**: the workspace standard is vitest (`pnpm -r test`). Conversion is small — the
    `bun:test` specifier plus two bun-only APIs: `import.meta.dir` (use
    `dirname(fileURLToPath(import.meta.url))`) and the flight-recorder test, which spawns a TS-capable
    runner for a victim script; it keeps spawning `bun` because `src/core/flight-recorder.ts` imports
    `./env` without an extension, which plain node ESM rejects.
- **Attempt**: fix strict-flag errors by casting.
  - **Failure Reason**: they are all real optionality. `exactOptionalPropertyTypes` needs
    `?: T | undefined` on `AdvisorSettings.disabledModels`, `ProcessRole.exitFile/done`,
    `LaunchResult`-adjacent `launchSub` opts, `SessionAdvisor.model`, `GateState.lastVerdict`.
    `noUncheckedIndexedAccess` needs guards in `parseVerdictArtifact` (regex groups),
    `pickSession` (`chosen.split(/\s/)[0]`), and `resolveClientTty` (`matching[0]?.[0]`).
- **Attempt**: un-export every knip finding by hand and hope.
  - **Failure Reason**: during the comment pass `LaunchFn` and `SessionAdvisor` lost their `export`
    keyword by accident (both ARE imported elsewhere). Caught only because every edit batch was
    re-diffed with a comment-stripping diff and `tsc`. ALWAYS diff comment-stripped old vs new.
- **Gotcha**: a nested `pi` started from inside a sub-agent pane poisons that pane's completion protocol.
  - **Failure Reason**: `tmux -e` writes into the **session** environment, and every child of the pane
    inherits it (`tmux -L pi-sub show-environment -t <session>` lists `PI_SUBAGENT`, `PI_SUB_EXIT_FILE`,
    `PI_SUB_DONE`, `PI_SUB_WRITE_WHITELIST`, `PI_SUB_WRITE_CHUNK_CHARS`, `PI_SUBAGENT_DEBUG`,
    `PI_WATCHDOG`, `PI_WATCHDOG_ON_STOP`). A grandchild pi therefore believes it is the pane. It has no
    watchdog when launched with `--no-extensions`, so `session/gate.ts` wrote **97 into the parent run's
    exit file** and sent **the parent's done channel** — the real main agent's `wait-for` returned early
    with a failure code while the pane was still working (observed 2026-12-14: `signals.log` gained a
    second `recorder installed` at the exact minute the verifier's own `rpc.mjs` spawned pi). Second
    symptom: the grandchild inherits `PI_SUB_WRITE_WHITELIST` aimed at the parent's `result.md`, so its
    `edit` / `deliverable_append` would overwrite the real deliverable.
  - Note this is not nested delegation: the pane registers no tools (`src/index.ts:29-38`), so `spawn_sub`
    is impossible. The leak needs only `bash` + `child_process.spawn`, and the pane's bash is open by design.
- **Gotcha**: `qmdr` inside the SRT sandbox still fails (`SQLiteError: unable to open database file`).
  Fallback: `ls docs/ai-context/handovers/` and match slugs.

## 3. Decision & Verified Solution

### Kept in code (real landmines, one line each)

- `completion/profile.ts`: ON_STOP ordering (write the exit file BEFORE the signal, because pi is still
  alive when the waiter wakes; `kill-session` SIGHUPs the pane shell so its `echo $?` never runs);
  `$PPID` vs pidfile authorization (a descendant that inherited the env must not kill the pane, and a
  gated branch still releases the waiter); `WATCHDOG_TOOL` copied from pi-watchdog, not imported;
  `source === "extension"` check; `-e` must follow `new-session`; positional prompt in `-p` mode;
  operator `PI_SUB_WRITE_CHUNK_CHARS` is read once in the main session and passed on as
  `--pi-kit-chunk-chars`; the pane gets no env at all.
- `launch/launch.ts`: mode preset flags first (pi single-value flags are last-wins); session-option
  chain must open with a complete command; measured 1800s wait (109 runs: median 243s, p90 688s,
  max 3186s); leftover `exit` file from a same-named run poisons the success check.
- `core/tmux.ts`: `TMUX=` cleared (nested-session refusal), `show-options -gqv` for a bare value,
  `status-*` are session options vs `window-status-*` window options, `bind-key` is server-global so the
  detach is guarded by the owner option, pane clicks stay unbound (the inner pi TUI needs the mouse),
  capture-pane cannot see the status line, tab-safe owner split.
- `core/flight-recorder.ts`: `appendFileSync` (no event loop after `exit`), `prependListener` before
  pi's graceful handler, and registering a listener cancels default terminate → forced exit in a
  macrotask.
- `session/*`: check-turn deadlock (done×verification), `source === "extension"` burst rule,
  `watchdog:state:query` re-broadcast, verifier-snapshot coverage rule, the `"PASS with paths: []"` bug,
  old ledger entries without `paths`, `systemPromptOptions.selectedTools` is a pre-handler snapshot,
  tools registered after `session_start` are auto-included back, `pi.sendMessage` unbound at load time,
  jiti injects `__filename`, oversized payload breaks the API before the agent sees it, blocked call stays
  in outbound history (one poisoned entry kills the run), `oldText` excluded from payload counting,
  append is not idempotent (tail echo is the only duplicate signal).
- `ui/*`: `ctx.abort()` maps to `restoreQueuedMessagesToEditor` and strands queued messages
  (incident 2026-11-04, session 01a1a438), unregistered `customType` renders as nothing,
  `MouseRegion.child` is read-only, clicks only in fullscreen, `proc.unref` cannot release stdio pipes,
  a dead tmux server wakes `wait-for` with code 0, `ctx.hasUI` is true in rpc mode, dim needs the
  boolean attribute on tmux 3.6a, `display-popup -E` blocks.
- `tools/advisor-settings.ts`: pi's `getSupportedThinkingLevels` is not exported and pi-ai is not a
  declared dep, so the algorithm is duplicated here.

### Migrated knowledge (now lives in this doc, removed from source)

- **Module layout**: `core/` (env names, paths, tmux primitives, config file) → `completion/` (wrap-up
  protocol) → `modes/` (brief + presetFlags + display per mode) → `launch/` (brief path, advisor fork
  path) → `session/` (pane-side gates + main-session gate) → `tools/` (one file per registered tool) →
  `ui/` (TUI only). Advisor left the brief/preset framework: it forks the transcript and waits inside the
  tool call, so it has no brief.md and no vcc step.
- **Two wrap-up profiles**: watchdog path runs interactive `pi` with `mode=keep` and passes the watchdog
  contract as flags (`--pi-kit-watchdog-config`, `--pi-kit-watchdog-pidfile`, `--pi-kit-watchdog-on-stop`),
  redirects only stderr (stdout stays visible to watchers), and does not roll back when the pane-died hook
  fails to register (ON_STOP still signals). Batch path runs `pi -p`, merges stdout+stderr into `log`,
  passes no watchdog flags, and MUST roll back on hook failure because the hook is its only signal source.
  Exit codes: 0 clean with a non-empty deliverable, 98 done without a deliverable, 97 pane self-check
  (watchdog requested without the extension), other non-zero/missing = crash or kill.
- **Ledger model (verification gate)**: entries `change / verifier / verdict / burst / nudge /
  limit-warn` replayed at `session_start`; ticket derived (`none/dirty/stale/checked`), never stored;
  PASS/PARTIAL clears exactly the snapshot; only human input opens a burst; a spent burst allows `done`
  (blocking it would wedge the session) but warns once.
- **Write protocol**: append-first (`deliverable_append`, one section per call, first call overwrites an
  empty file), `edit` for corrections, `write` excluded from every sub-agent preset.
- **Dead code deleted during the pass**: `src/registry.ts` kept the `where`/`note` requirement at each
  call site but dropped the never-read `registrations` array and `eventRegistrations()` /
  `formatEventRegistrations()`; `ENV_BASH_GUARD_MODE` deleted (see
  `20261214-advisor-readonly-fence-lost.md`).
- **Watchdog flag names are duplicated on purpose**: `completion/profile.ts` holds the strings
  `pi-kit-watchdog-config` / `-pidfile` / `-on-stop` as local constants (same rule as `WATCHDOG_TOOL`:
  two separately installed packages, no cross-import, rename must be mirrored).

### Done 2026-12-14: the pane contract moved from env to CLI flags (was: open item)

`process.env` is copied to every child; `process.argv` is not. So the pane contract now passes as
extension flags, which removes the class instead of one instance.

**What shipped** (`src/core/pane.ts` new, `src/core/env.ts` deleted):

- Names carry the `pi-kit-` prefix (`--pi-kit-pane`, not `--sub-pane`) so they are unmistakable in
  `pi --help`, in a pane's command line, and against any future pi flag or another extension's flag.
  Renamed from the original `sub-` spelling on 2026-12-14, right after the first real-pi proof.
- Flags: `--pi-kit-pane`, `--pi-kit-watchdog`, `--pi-kit-web`, `--pi-kit-exit <path>`, `--pi-kit-done <channel>`,
  `--pi-kit-debug <path>`, `--pi-kit-artifact <path>`, `--pi-kit-chunk-chars <n>`, `--pi-kit-socket <name>`,
  `--pi-kit-verdict <path>`.
- Readers: `index.ts` (role branch + `registerPaneFlags(pi)`), `session/gate.ts`,
  `session/write-fence.ts`, `session/append-tool.ts`, `core/flight-recorder.ts`,
  `launch/verdict-extension.ts` (advisor pane). Writer: `paneFlags()` used by `launch/launch.ts`.
- `completion/profile.ts` lost `baseEnvArgs` entirely, and there is now **no `tmux -e` in the launch at
  all**: `CompletionProfile.watchdogArgs` carries pi-watchdog's three flags (`--pi-kit-watchdog-config`,
  `--pi-kit-watchdog-pidfile`, `--pi-kit-watchdog-on-stop`) into the same command line. pi-watchdog reads
  them in its own `src/pane.ts` (flag first, env fallback for manual use), registers them in its factory,
  and the ON_STOP "fired" stamp moved out of `policy.ts` into the chain itself, which knows the log path.
- The factory parses `process.argv` itself because pi applies CLI flag values only after extensions load
  (`docs/extensions.md:1906`: in the factory `getFlag()` returns the default) — and the pane branch must
  be decided in the factory so no delegation tool is ever registered. `registerFlag` is still called, so
  pi validates and documents the options.
- `PI_SUB_WRITE_CHUNK_CHARS` survives as an **operator knob read once in the main session**, converted to
  `--pi-kit-chunk-chars`; the pane env no longer carries it.
- Tests drive argv via `tests/helpers/argv.ts` (Node argv is `[execPath, scriptPath, ...userArgs]`, and the
  reader skips the first two). 92 tests now: 89 migrated behaviors + 3 for the flag design (identity flags
  emitted, watchdog flag absent on the batch profile, a stray `--pi-kit-artifact` in a main session is inert).

**Real-pi 1.9.0 proof, run after the rename** (`PI_CODING_AGENT_DIR=/tmp/pi-kit-agent` with packages pointed
at the workspace copies): `pi -p --no-session --pi-kit-pane --pi-kit-artifact … --pi-kit-chunk-chars 20
--pi-kit-debug …` starts with no unknown-option error; `deliverable_append` writes the artifact; an `edit`
to another path is refused with `This sub-agent's writes are fenced to one file: … which is outside the
fence.`; no delegation tool exists in that session; the flight recorder logs
`recorder installed` → `process exit code=0`.

**New hard coupling — must be told to the user**: main session and pane must run the *same* version. pi
rejects an unregistered option, so a pane whose `settings.json` still points at the old
`pi-extension-tmux-subagent` dies with exit 1 and
`Unknown options: --pi-kit-pane, --pi-kit-exit, --pi-kit-done, --pi-kit-debug, --pi-kit-artifact,
--pi-kit-chunk-chars, --pi-kit-watchdog`
(the live observation was taken before the rename and listed the `--sub-*` spellings; same failure, same
reason). The `settings.json` switch that `docs/migration-plan.md` defers until parity is therefore a
**prerequisite** for using the workspace copy, not a cleanup afterwards.

**Dead code removed 2026-12-14 (was found on the way)**: nothing ever injected `PI_SUB_WEB` (nor passed
`--pi-kit-web`) — since upstream `d82e00f` the web pane loads pi-web-access through `--extension`, so
`role.web` was always false and `session/web-bootstrap.ts` never ran. Deleted with the user's go-ahead:
`session/web-bootstrap.ts` (persona reshape + in-process dynamic load + tool narrowing + failure note),
the `web` flag and `ProcessRole.web`, and the `bootstrapWebResearch` call in `index.ts`. The lookup that
`modes/presets.ts` still needs (`resolveWebAccessDir`) moved to `src/core/web-access.ts` unchanged.

- API exists: `pi.registerFlag(name, { type: "string" | "boolean", default })` and `pi.getFlag(name)`
  (`@earendil-works/pi-coding-agent` dist/core/extensions/types.d.ts:1288). An unregistered `--foo` is a
  hard error (`dist/core/agent-session-services.js:40`), so declaring the flags is required anyway.
- **Trap**: pi's own docs state "in the factory, `getFlag()` returns the default"
  (`docs/extensions.md:1906`) because CLI values are applied after extension load. The pane branch must be
  decided **inside the factory** (tools must not be registered at all), so the factory reads argv itself:
  `process.argv.indexOf("--pi-kit-pane")` / the next element. Roughly six lines.
- Mapping: `PI_SUBAGENT` → `--pi-kit-pane`, `PI_SUB_EXIT_FILE` → `--pi-kit-exit`, `PI_SUB_DONE` → `--pi-kit-done`,
  `PI_SUB_WRITE_WHITELIST` → `--pi-kit-artifact`, `PI_SUB_WRITE_CHUNK_CHARS` → `--pi-kit-chunk-chars`,
  `PI_SUBAGENT_DEBUG` → `--pi-kit-debug`, `PI_SUB_WEB` → `--pi-kit-web`; the advisor pane's
  `PI_SUB_VERDICT_ARTIFACT` / `PI_SUB_SOCKET` become flags read by `launch/verdict-extension.ts`.
- **Landmine found while testing this (real-pi, 2026-12-14)**: a flag value that is inlined into the pane
  command line must be `shQuote`d. The first version passed the ON_STOP chain and
  `timeout=5 max=50 mode=keep` as bare argv items; the pane shell split the chain on `;` and `>`, and the
  pane died with an empty log before the extension loaded. Symptom: `pane-died hook failed to register
  (no such window: …)` and a run dir with only `brief.md`.
- **Lockstep now spans three packages**: the pane must load the same-version `tmux-subagent` *and*
  `pi-watchdog`. An older copy on either side makes pi exit with `Unknown options: --pi-kit-…` (loud, not
  silent) — `settings.json` must point at the workspace copies of both before this is usable.
  has — have the pane shell record `$$` (e.g. `PI_SUB_PANE_PID=<dir>/pane.pid`) and skip the whole
  pane-side branch unless `process.ppid` matches. Four lines, fixes both symptoms, but it guards one
  instance instead of removing the leak.


### Real-pi 1.9.0 load test (done 2026-12-14)

```bash
# only the migrated copy loads; --mode json is the source of truth (print stdout is empty with
# extensions that terminate turns)
nohup pi --no-extensions -e /Users/jooooody/Projects/pi-kit/packages/tmux-subagent/src/index.ts \
  --mode json -p 'call spawn_sub once … then bash wait-for … then cat exit and result.md' \
  > /tmp/sub-load.json 2>/tmp/sub-load.err &

grep -o '"customType":"[^"]*"' /tmp/sub-load.json | sort | uniq -c   # pi-subagent-brief, verification-gate
TMUX= tmux -L pi-sub list-panes -a -F '#{session_name} #{@pi-sub-mode} #{@pi-sub-parent-session}'
ls /tmp/pi-sub-<session>/            # brief.md exit result.md log signals.log
cat /tmp/pi-sub-<session>/result.md; cat /tmp/pi-sub-<session>/exit
```

Verified: extension loads with no stderr, `spawn_sub` registered with its schema, tmux session
`write-a-deliverable-whose-entire-content-e58q` created on the `pi-sub` socket with `@pi-sub-mode=task`
and the owner session id, `brief.md` written (task brief template with the append-first section),
`result.md` = `OK`, `exit` = 0, flight recorder shows `recorder installed` +
`process exit code=0`, and after the main pi exited the pane was gone (the reaper fired on `quit`). With
`--no-extensions` the watchdog is absent, so this run exercised the **batch** profile; the agent-widget
marker entry correctly did NOT appear (`ctx.mode !== "tui"` gate). Note: the pane itself starts a plain
`pi`, so it loads `~/.pi/agent/settings.json` packages — pane-side code (fence, append tool, self-check)
runs from the old path until settings.json points at the workspace copy.

### Independent verification (round 1, 2026-12-14)

Report: `/tmp/pi-sub-task-user-s-request-verbatim-docs-migrat-orbu/result.md` → **`VERDICT: PARTIAL`**.
Criteria 1-4, 6, 7 PASS under independent re-execution (it rebuilt the comparison at transpile level with
comments removed, plus a string-literal walk, so every model-facing brief/prompt/cheatsheet string was
proved byte-identical; it loaded the migrated copy itself in `--mode rpc`, read `get_commands` with
`source=extension` and the workspace path, and ran its own delegation end-to-end). PARTIAL only for one
leg it could not reproduce (its timer killed the main pi before the pane wrapped up, and the env leak
above poisoned its own run) — no code difference, no regression, no crash path found.

Three doc claims it caught were fixed after the report: the stale README paragraph asserting
`PI_BASH_GUARD_MODE=advisor` is injected (deleted — it contradicted the corrected section), the
`src/registry.ts` header over-claiming every `pi.on` goes through `onEvent` (`launch/verdict-extension.ts`
calls `pi.on` directly), and the module/line counts in §1.

### Checks to re-run after any cleanup

```bash
cd /Users/jooooody/Projects/pi-kit/packages/tmux-subagent
pnpm typecheck && pnpm check:biome && pnpm test      # 89/89 = the original `bun test` count
cd /Users/jooooody/Projects/pi-kit && pnpm knip      # pinned 5.88.1, must print nothing
```

## 4. Hard Constraints for Future AI

- NEVER identify a pane by env again: `session/gate.ts`, the write fence, `deliverable_append` and the
  flight recorder read only CLI flags through `src/core/pane.ts`. A new pane-side input means a new flag
  plus `registerPaneFlags`.
- ALWAYS keep the main-session and pane versions in lockstep: pi rejects an unregistered option, so a
  stale pane copy fails the whole delegation with exit 1.
- NEVER re-add a comment that restates code; design intent lives in this doc and the README.
- NEVER re-add a comment that restates code; design intent lives in this doc and the README.
- NEVER trust a comment-only edit: diff the comment-stripped files before claiming "no behavior change".
- NEVER judge a real-pi run by `pi -p` text stdout; use `--mode json` (and `--mode rpc` for status lines).
- NEVER assume the pane runs the workspace copy; it loads settings.json packages unless switched.
- ALWAYS keep `@earendil-works/pi-tui` pinned to the version pi-coding-agent depends on, or the `TUI`
  types split into two declarations.
