---
created_at: 2026-12-12
updated_at: 2026-12-12
topic: git-reset-hard-data-loss-recovery
status: resolved
affected_modules: [workspace, git, shared-worktree]
tags: [git, reset-hard, data-loss, uncommitted-changes, fsck, unreachable-blobs, recovery, grove-worktree]
---

# `git reset --hard` Wiped Uncommitted Work — Recovery via Unreachable Blobs

## 1. Context & Problem
While testing the new pre-commit hook, a throwaway test commit (`test: hook e2e`, 1 file) had to be undone. Running `git reset --hard HEAD~1` removed the test commit AND silently destroyed ALL uncommitted working-tree changes — two full work batches plus another grove peer's edits to `docs/migration-plan.md`. Shared worktrees make this worse: the blast radius includes other agents' uncommitted work.

## 2. Pitfalls & Failed Attempts (Gotchas - DO NOT REPEAT)
- **Attempt**: `git reset --hard HEAD~1` to remove a test commit that only contained one file.
  - **Failure Reason**: `--hard` resets EVERY tracked file to the target commit, not just the committed one. All uncommitted modifications were discarded instantly and silently. The test commit itself was harmless; the flag was the mistake.
- **Attempt**: Recover from git reflog / stash.
  - **Failure Reason**: Reflog only holds committed/referenced states. Uncommitted changes never entered the object store through reflog paths, and no stash existed. `git log -S` / `git show` of the test commit only contained the one test file.
- **Attempt**: Ask the peer (main-4) to resend its edits.
  - **Failure Reason**: The peer had already exited; its conversation was gone. In a shared worktree there is no second copy of uncommitted work.

## 3. Decision & Verified Solution
- **Chosen Approach**: Recover from git's unreachable blobs. Any file that was EVER `git add`-ed (even briefly, unstaged right after) left a blob in the object store. During hook tests, several files had been staged incidentally, and biome's `--staged`/`stage_fixed` operations staged more. `git fsck --unreachable --no-reflogs` lists them; `git cat-file -p <sha>` dumps content; match by header lines.
- **Key Changes**: All lost files restored byte-exact from blobs (verified with `diff` against the blob, e.g. `git cat-file -p 00657cc2... | diff - docs/migration-plan.md` → no output). Remaining files re-applied from the session transcript.
- **Minimal Code / Command Reference**:
  ```bash
  # list candidate blobs, then peek at their first lines to identify the file
  git fsck --unreachable --no-reflogs | grep blob
  for b in $(git fsck --unreachable --no-reflogs | awk '/blob/{print $3}'); do
    echo "$b :: $(git cat-file -p $b | head -1 | cut -c1-60)"
  done
  git cat-file -p <sha> > <restored-path>   # verify with diff first
  ```
  Safe way to undo a test commit (verified):
  ```bash
  git reset -q --soft HEAD~1 && git restore --staged <file> && rm <file>
  ```

## 4. Hard Constraints for Future AI
- NEVER run `git reset --hard` to undo a test commit; ALWAYS use `--soft` + `git restore --staged` + explicit `rm` of only the throwaway file.
- In a shared grove worktree, ANY `--hard`/`--force`/discard operation can destroy other peers' uncommitted work — treat the whole working tree as owned by others too.
- If uncommitted work is lost: IMMEDIATELY run `git fsck --unreachable --no-reflogs` and triage blobs by content — files that were ever staged are recoverable; never-staged files are gone (redo from transcript).
- When testing hooks that auto-stage (`stage_fixed`, biome `--write --staged`), expect them to create unreachable blobs — this is why recovery worked.
