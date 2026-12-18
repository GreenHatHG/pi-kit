#!/usr/bin/env bash
# Verify every file deploy.sh manages is still a symlink to this repo.
# Guards against tools that replace config files via rename (breaking the link)
# -- pi's settings writer is the main suspect.
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
fail=0
check() {
  local dst="$1"
  if [ -L "$dst" ] && [ -e "$dst" ]; then
    return 0
  fi
  echo "BROKEN: $dst (expected symlink into $root)"
  fail=1
}
check "$HOME/.oh-my-zsh/custom/pi-kit.zsh"
check "$HOME/.gitconfig"
check "$HOME/.pi/agent/settings.json"
check "$HOME/.pi/agent/models.json"
check "$HOME/.pi/agent/web-search.json"
check "$HOME/.pi/agent/subagent_advisor.json"
# Only files deploy.sh actually manages. Iterating $HOME globs (old behavior)
# false-alarmed on hand-written local files, e.g. prompts not kept in the repo.
# NOTE: root here is the dotfiles dir (script sits in dotfiles/bin), not the repo root.
# -L || -e so a DANGLING managed symlink is still checked (-e alone skips it).
for f in "$root"/instructions/*.md; do
  dst="$HOME/.pi/agent/instructions/main/$(basename "$f")"; { [ -L "$dst" ] || [ -e "$dst" ]; } && check "$dst"
done
for f in "$root"/prompts/*.md; do
  dst="$HOME/.pi/agent/prompts/$(basename "$f")"; { [ -L "$dst" ] || [ -e "$dst" ]; } && check "$dst"
done
for f in "$HOME"/.byobu/status "$HOME"/.byobu/statusrc "$HOME"/.byobu/color \
         "$HOME"/.byobu/color.tmux; do
  { [ -L "$f" ] || [ -e "$f" ]; } && check "$f"
done
[ "$fail" = 0 ] && echo "all links ok"
exit $fail
