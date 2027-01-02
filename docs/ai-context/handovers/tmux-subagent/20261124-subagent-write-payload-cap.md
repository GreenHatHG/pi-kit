---
created_at: 2026-11-24
updated_at: 2027-01-02
topic: subagent-write-payload-cap
status: resolved
affected_modules: [session/append-tool, session/write-fence, completion/profile, modes/briefs, modes/presets, modes/types, core/env, index, tests/append-tool.test, tests/write-fence.test, tests/preset-flags.test]
tags: [subagent, write-fence, payload-limit, tmux, api-limits, append-first, deliverable_append, chunked-writing, context-hook, history-sanitizer, output-tokens]
---

# Sub-agent deliverable writing: payload cap + append-first protocol (deliverable_append)

## 1. Context & Problem
A sub-agent writes its deliverable (`result.md`) inside a fenced tmux pane. The whole report travels as tool-call arguments, i.e. model output tokens. Some APIs reject or truncate oversized tool-call arguments before the call reaches pi: the model sees no error, cannot retry, and the run dies silently with no deliverable (Anthropic documents `max_tokens` cutting `tool_use` input JSON mid-generation; OpenAI-compatible harnesses mislabel a length-cut call as valid `tool_calls`, causing infinite retry loops — see Cline #8389/#8739/#3386, pydantic-ai #3118, TanStack/ai #1853).

Facts that frame the fix: every sub-agent pane gets `PI_SUB_WRITE_WHITELIST` via `baseEnvArgs` in `src/completion/profile.ts`; `src/session/write-fence.ts` enforces the fence; `src/session/append-tool.ts` registers the write tool. The advisor mode is a different flow (`--no-extensions` + verdict extension whose handler writes the artifact) — advisor is unaffected by all of this.

Follow-up (2026-11-25): the size gate alone was NOT enough. A blocked call was already model output when the gate saw it, so it stayed in session history. Every later LLM request re-sent the oversized argument and the API rejected the whole run again — one poisoned history entry killed the session forever. Fix: the `context`-hook history sanitizer (Section 3).

Follow-up (2026-11-28, paradigm shift): skeleton-first (write headings + one-line placeholders, then fill one section per `edit`) failed in practice. Models must recall their own placeholder text as the exact `edit` anchor; mis-remembered anchors cause block/retry loops. The protocol was replaced by append-first writing with a dedicated `deliverable_append` tool, and pi's whole-file `write` was removed from every sub-agent mode.

Follow-up (2027-01-02, paradigm shift): the chunk-cap config surface moved from request-level LLM parameters to program-only config. The main agent had passed `max_char: 5000` in a `spawn_sub` call; that value always enabled chunking and overrode the operator's `deliverableWriteChunkMaxChars: null`. The user ruled: ALL chunking parameters are program-controlled, never LLM-controlled.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)
- **Attempt (superseded 2026-11-28): skeleton-first protocol — one `write` with headings + placeholders, then fill one section per `edit` call.**
  - **Failure Reason**: `edit` requires exact `oldText` match. The model must recall placeholder text written many turns ago; any drift -> block -> retry loop. Placeholders are often non-unique, so even correct content fails the match. `oldText` is wasted output on every fill call. Generation order fights the protocol (model generates left-to-right, skeleton-first forces plan-then-backfill). This is the same exact-anchor-recall problem the whole industry engineers around (fuzzy matchers, line hints, multi-stage correction) — pi would have to rebuild those workarounds.
- **Attempt (2026-11-24, reversed): "NEVER add an append tool" constraint.**
  - **Failure Reason (of the constraint, not of append)**: The original objection was that an append tool cannot bound payload size. That objection died once the fence's size gate + history sanitizer were extended to cover `deliverable_append` — the tool is now bounded by the same mechanisms that bound write/edit. Do not re-raise this objection.
- **Attempt (2026-11-24, reversed): keep `write` as a backstop for "full rewrite of a small deliverable".**
  - **Failure Reason**: Whole-file `write` is the documented failure magnet (truncated/empty `content` at output-token limits). After `deliverable_append` exists, `write`'s only job is rewrites under the 4000-char cap — a narrow path not worth the failure mode. The user explicitly ordered removal including the fence's write handling. Fence and sanitizer no longer know `write` at all.
- **Attempt (2026-11-24, still-valid rejection): strict append-only (remove `write` AND `edit`).**
  - **Failure Reason**: Leaves no way to fix already-written text; verification reports must end with exactly one `VERDICT:` line. edit stays for corrections; append for new content.
- **Attempt (2026-11-24, still-valid rejection): cap only `write`, leave `edit` unbounded.**
  - **Failure Reason**: Models use `edit` as an append mechanism (match tail line, put "tail + rest" into `newText`). The cap must cover `newText`.
- **Attempt (2026-11-25, still-valid rejection): rely on the `tool_call` size gate alone.**
  - **Failure Reason**: The gate runs after the model emitted the call. That call is already in session history and re-kills every later request. The `context` sanitizer is the part that heals the run; keep both.
- **Attempt (2026-11-25, still-valid rejection): repair history via `sessionManager.branch()` or entry deletion.**
  - **Failure Reason**: Session is append-only; `branch()` moves the leaf and confuses the running turn.
- **Gotcha (2026-11-24): `tmux -e` overrides inherited env.** An operator-exported `PI_SUB_WRITE_CHUNK_CHARS` never reaches the pane unless `baseEnvArgs` re-injects it verbatim (`process.env[ENV]?.trim() || DEFAULT`). Invalid values mean gate OFF, not default.
- **Gotcha (2026-11-24): `oldText` never counts toward the payload.** It is replaced text, not added model output. Payload = `content` (write/append) or the SUM of `edits[].newText`.
- **Gotcha (2026-11-28): append is not idempotent.** A crash in the window between fs write and tool-result delivery, then a retry, duplicates the section. Chosen mitigation: the tool result echoes file tail + total size (`Appended N chars; file now M chars. Ends with: "..."`), so the model can spot and trim a duplicate with `edit`. No server-side dedup — user-approved tradeoff. Verified: 30-40 parallel appends lose nothing and duplicate nothing (`withFileMutationQueue` serializes).
- **Attempt (reversed 2027-01-02): request-level `max_char` / `write_mode` parameters on the `spawn_sub` / `web_research` / `verification` tool schemas.**
  - **Failure Reason**: Precedence in `resolveDeliverableWriteLimit()` made a request `max_char` always win over the global setting and always enable chunking. The main agent passed `max_char: 5000` by habit; the operator's `deliverableWriteChunkMaxChars: null` (no cap) was silently ignored, and the sub-agent chunked. Config read from the LLM's launch arguments cannot be trusted as policy — the user ruled parameters must be program-controlled only.
- **Attempt (reversed 2027-01-02): `DEFAULT_DELIVERABLE_WRITE_CHUNK_MAX_CHARS = 4000` / `DEFAULT_CHUNK_CHARS = 4000` fallback when writeMode was "chunked".**
  - **Failure Reason**: "chunked with no configured cap" was an LLM-reachable state (`write_mode: "chunked"`), so the default silently re-enabled chunking after the operator set the global to null. Both defaults are deleted: unset/invalid setting = no cap = single-call write.
- **Gotcha (2027-01-02): pi's secret-masking placeholders break scripted edits.** Tool output masks secrets as `undefined,`-style tokens; an `edit` whose oldText/newText spans those lines can write literal placeholder text or mismatch whitespace, producing TS1005/TS1128 syntax errors. ALWAYS run `pnpm typecheck` after editing those files, and fix structure by reading the raw layout first (`sed -n ... | cat -et`) instead of trusting the masked render.
- **Gotcha (2026-11-28): changing a tool set leaves stale prose everywhere.** After removing `write`, three verification rounds each found one stale text claim: briefs.ts Boundaries line ("read/bash/write/edit"), README whitelist paragraph, README web-research tool-set sentence, and README payload-cap topic sentence ("write/edit 还有第二道闸门"). ALWAYS grep briefs + README + presets for the old tool name after any tool-set change.

## 3. Decision & Verified Solution
- **Chosen Approach (2026-11-28)**: Append-first writing on a dedicated `deliverable_append` tool; pi's whole-file `write` excluded from every sub-agent pane. No path parameter (the tool targets the whitelisted artifact by design — it can never be an out-of-fence call); first call creates the file (with parent dirs), later calls append one section each; result echoes appended chars + file size + tail (~last 80 chars, whitespace-flattened) for retry-duplicate detection. `edit` stays fenced + capped for corrections. Protocol in all briefs: one `deliverable_append` per section, `edit` to fix, no skeleton, no `write`.
- **Key Changes**:
  - `src/session/append-tool.ts` (new): `setupAppendTool(pi)` registers `deliverable_append(content)`; registered only when `PI_SUB_WRITE_WHITELIST` is set (sub-agent panes, never the main session); uses pi's `withFileMutationQueue` on the artifact path (parallel appends serialize; verified 30-40 concurrent chunks, zero loss/duplication).
  - `src/session/write-fence.ts`: `payloadChars` counts `deliverable_append.content` (and `edits[].newText` sum; `oldText` excluded); the `tool_call` handler inspects only `edit` + `deliverable_append` (append short-circuits to the size gate — no path check possible); ALL `write` handling removed; shared `overCapReason()` names the cap + append-first protocol; history sanitizer rewrites oversized `edit` -> one tiny placeholder edit, oversized `deliverable_append` -> `{ content: placeholder }` (no path key added), `write` passes through untouched (the tool no longer exists in panes).
  - `src/modes/types.ts`: `taskMode.presetFlags` = `["--exclude-tools", "write"]` (was `[]`). pi's `--exclude-tools` removes one tool without pinning an allowlist, so no drift from pi defaults.
  - `src/modes/presets.ts`: `VERIFICATION_TOOLS = ["read","bash","edit","deliverable_append"]` (no write); `verificationPresetFlags` and `webResearchPresetFlags` add `--exclude-tools write` on BOTH watchdog and `-p` fallback paths; verification system prompt teaches append-first.
  - `src/modes/briefs.ts`: `buildChunkedWriteSection()` teaches append-first in all three briefs; verification Boundaries line lists `read/bash/edit/deliverable_append[/watchdog_decide]`.
  - `src/completion/profile.ts`: unchanged from 2026-11-24 — `baseEnvArgs` injects `PI_SUB_WRITE_CHUNK_CHARS=${process.env[...]?.trim() || 4000}` (tmux -e override gotcha above). **[SUPERSEDED 2026-12-14]** the pane contract no longer uses env at all: `baseEnvArgs` is gone, `src/core/pane.ts` emits `--pi-kit-chunk-chars` / `--pi-kit-artifact` / `--pi-kit-exit` / `--pi-kit-done` / `--pi-kit-debug` / `--pi-kit-pane`, and `PI_SUB_WRITE_CHUNK_CHARS` survives only as a main-session operator knob read into that flag. See `20261214-tmux-subagent-migration-comment-cleanup.md`.
  - Tests: `tests/append-tool.test.ts` (new: registration gate, create/append, echo, empty-file case), `tests/preset-flags.test.ts` (new: pins `--exclude-tools write` in all three modes — future preset edits cannot silently reintroduce write), `tests/write-fence.test.ts` (payload counting, cap boundaries, sanitizer shapes, no-path append). Suite: 81 pass.
- **Verification trail (adversarial verifier sub-agents)**: Round 1 (append tool, 8 criteria): VERDICT PASS — incl. sanitizer shapes, tool-call id/pairing survival, main-session inertness. Round 2 (write removal, 6 criteria): mechanics C1-C4+C6 PASS; FAIL on briefs.ts:60 stale tool list -> fixed. Round 3: round-2 fixes + README 150/197 confirmed PASS; FAIL on README:199 topic sentence "write/edit 还有第二道闸门" — the fix was REJECTED by the verification gate (burst budget exhausted) and silently never landed. Final burst (2026-11-28, 2 rounds): round 1 re-confirmed criteria 1-4+7 PASS and FAILed only on README:199 (proving the fix had not landed); the line was re-fixed; round 2 VERDICT PASS on all 7 criteria — incl. README:199 on disk, handover promise audit (Section 3 line-by-line vs code, incl. independently reproducing the 40-parallel-append zero-loss claim), main-session non-registration probe, and 14-probe fence/sanitizer/append suite (probe 5: oversized write to a foreign path produces NO block — the fence no longer knows write).
- **Key Changes (2027-01-02)**:
  - `src/tools/spawn-sub.ts`, `src/tools/web-research.ts`, `src/tools/verification.ts`: `max_char` and `write_mode` parameters removed from the TypeBox schemas and the execute bodies; `launch()` calls lost the trailing options argument.
  - `src/tools/shared.ts`: `LaunchFn` signature lost the `writeOptions` parameter. `src/index.ts`: launch callbacks updated.
  - `src/core/config.ts`: `DeliverableWriteOptions`, `DeliverableWriteMode`, `resolveDeliverableWriteLimit()`, `DEFAULT_DELIVERABLE_WRITE_CHUNK_MAX_CHARS` deleted. `resolveDeliverableWriteChunkMaxChars()` is the only resolver.
  - `src/core/pane.ts`: `paneFlags()` takes no `writeOptions`; it emits `--pi-kit-chunk-chars` only when `resolveDeliverableWriteChunkMaxChars()` returns a positive integer. `DEFAULT_CHUNK_CHARS` deleted.
  - `src/modes/briefs.ts` + `src/modes/types.ts`: brief builders lost the `writeOptions` parameter; `buildWriteSection()` reads the global setting directly ("write in one call" vs "each chunk at most N characters").
  - `src/launch/launch.ts`: `launchSub` opts lost `writeOptions`.
  - Tests: removed the chunked-fallback case in `tests/write-fence.test.ts` and a mock constant in `tests/advisor-fork.test.ts`. Suite: 145 pass.
  - Commit: `788647c refactor(tmux-subagent): make deliverable_append chunking program-controlled only`.
- **Minimal Code / Command Reference**:
  ```ts
  // src/core/config.ts — the only resolver left; no request-level override exists anymore
  export function resolveDeliverableWriteChunkMaxChars(): number | undefined {
    const value = piKitSection("tmuxsubagent")?.["deliverableWriteChunkMaxChars"];
    return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
  }

  // src/core/pane.ts — emit the flag only when a cap is configured
  const chunkChars = resolveDeliverableWriteChunkMaxChars();
  if (chunkChars !== undefined) args.push(`--${PANE_FLAGS.chunkChars}`, String(chunkChars));

  // src/session/append-tool.ts — the tool; no path param, targets the whitelisted artifact
  const target = process.env[ENV_SUB_WRITE_WHITELIST]?.trim();
  if (!target) return; // main session: no tool
  pi.registerTool({
    name: "deliverable_append",
    parameters: Type.Object({ content: Type.String({ description: "The next chunk of the deliverable (one section)." }) }),
    async execute(_id, params) {
      return withFileMutationQueue(target, async () => {
        const existed = await stat(target).then(s => s.size > 0).catch(() => false);
        if (existed) await appendFile(target, params.content, "utf8");
        else { await mkdir(dirname(target), { recursive: true }); await writeFile(target, params.content, "utf8"); }
        // echo tail + size so the model can spot a retry-duplicated section
        return { content: [{ type: "text", text: `Appended ${params.content.length} chars; file now ${after.size} chars. Ends with: ${tail}` }] };
      });
    },
  });

  // src/session/write-fence.ts — append is inherently in-fence: size gate only, no path check
  if (e.toolName === "deliverable_append") {
    if (cap !== undefined && payloadChars(e.toolName, input) > cap) return { block: true, reason: overCapReason(e.toolName, input, cap) };
    return;
  }

  // src/modes/types.ts + presets.ts — write excluded everywhere (exclude-tools, no allowlist drift)
  taskMode.presetFlags = () => ["--exclude-tools", "write"];
  VERIFICATION_TOOLS = ["read", "bash", "edit", "deliverable_append"];
  ```

## 4. Hard Constraints for Future AI
- The payload cap and the history sanitizer are the load-bearing pair. NEVER assume the `tool_call` gate alone fixes API-side payload rejection — a blocked call stays in history and re-kills every later request. Keep both.
- ALWAYS sanitize the OUTBOUND clone (pi's `context` event messages), NEVER the session file. SessionManager is append-only; `branch()` is not a repair tool. Keep `toolCall.id` and the paired `toolResult` untouched. Sanitizer stays inert when the cap is unset.
- The payload is `content` (append) or the SUM of `edits[].newText`; `oldText` is always excluded.
- Invalid cap values mean gate OFF (no cap), never "fall back to a default"; there is NO default cap since 2027-01-02 — unset/null setting = single-call write. NEVER hardcode a cap number in briefs (the brief renders "at most N characters" only when the setting yields a positive integer).
- NEVER expose chunking parameters (`max_char`, `write_mode`) on any LLM-facing tool schema. Chunk-cap configuration is program-controlled ONLY via `piKit.tmuxsubagent.deliverableWriteChunkMaxChars` in the global settings.json.
- No whitelist env = no fence, no cap, no `deliverable_append` (main session must stay uncapped and tool-free).
- `deliverable_append` must NEVER grow a path parameter; it targets the whitelisted artifact by design.
- pi's whole-file `write` stays excluded from every sub-agent mode. Do NOT reintroduce it as a "rewrite backstop". Main-session tools (verification-gate change recorder, verification.ts) still legitimately reference write/edit — write is only removed from panes, not the main session.
- Append is not idempotent (approved tradeoff): the tail echo is the only duplicate mitigation; the model trims via edit. Do not add silent server-side dedup without revisiting the design.
- When changing any sub-agent tool set, ALWAYS grep briefs + presets + README for the old tool name — stale prose claims survived four verification rounds before being caught (briefs.ts:60, README:150/197/199). One fix (README:199) was blocked by a verification-gate budget refusal and silently never landed; ALWAYS re-read the target line on disk after a blocked edit instead of trusting the conversation narrative.
- Industry evidence backing the design (web-research report 2026-11-26): tool-call payloads are model output and inherit max_tokens truncation (Anthropic docs; Cline #8389/#8739/#3386; pydantic-ai #3118); no flagship agent chunks whole-file writes — they use anchored diffs (Codex apply_patch, Cline replace_in_file, Cursor, aider); append prior art: MCP filesystem `append_file`, OpenHands PR #2346; whole-file write is the documented failure magnet.
- Design coupling to remember: the fence no longer knows `write` at all, so pane write-safety now depends on the preset flags (`--exclude-tools write` in all three modes). `tests/preset-flags.test.ts` is the guard that keeps this coupling honest — do not delete it.
- Previously unverified items from earlier rounds are now covered by the final PASS (2026-11-28, burst 2 round 2): README:199 verified on disk; handover Section 3 audited line-by-line against code. Still genuinely out of scope (pre-existing, separate flows): README:94 advisor tool-set line, `src/core/env.ts`/`src/completion/profile.ts` docstrings mentioning write/edit, README:167/169 main-session verification-gate text (main session keeps write).
