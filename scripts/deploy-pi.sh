#!/usr/bin/env bash
set -u

PACKAGES=(
  bash-guard
  commit-guard
  doubao-translate
  metrics
  qmd-index
  run-limit
  tool-token-est
  tmux-subagent
  watchdog
)
RETRY_SOURCE='https://github.com/monotykamary/pi-retry'

usage() {
  cat <<'EOF'
Deploy pi-kit extensions to Pi Coding Agent.

Usage:
  ./scripts/deploy-pi.sh [--all | --packages name1,name2] [--local]

Options:
  --all                 Install all extensions, including pi-retry.
  --packages LIST       Comma-separated package names. Use pi-retry for the
                        external retry plugin.
  --local               Install into the current project's Pi settings.
                        By default, install globally.
  -h, --help            Show this help.

With no selection option, an interactive numbered menu is shown.
In a non-interactive shell, use --packages or --all.
When watchdog is selected, settings are checked for pi-retry order and the
required piRetry/piKit values. Settings files are never edited.
EOF
}

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 2
}

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 2
local_install=0
selection_mode='menu'
selection_value=''

while (($#)); do
  case "$1" in
    --all)
      [[ "$selection_mode" == menu ]] || fail 'Choose only one of --all and --packages.'
      selection_mode='all'
      ;;
    --packages)
      [[ "$selection_mode" == menu ]] || fail 'Choose only one of --all and --packages.'
      (($# >= 2)) || fail '--packages needs a comma-separated list.'
      selection_mode='packages'
      selection_value=$2
      shift
      ;;
    --local)
      local_install=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "Unknown option: $1"
      ;;
  esac
  shift
done

if [[ "$selection_mode" == menu ]]; then
  [[ -t 0 ]] || fail 'No interactive terminal. Pass --all or --packages name1,name2.'
  printf 'Choose extensions by number (comma-separated), or enter a for all:\n'
  printf '  1) pi-retry (external recovery plugin)\n'
  for i in "${!PACKAGES[@]}"; do
    printf '  %d) %s\n' "$((i + 2))" "${PACKAGES[$i]}"
  done
  printf '> '
  IFS= read -r selection_value || fail 'Could not read a selection.'
  [[ -n "$selection_value" ]] || fail 'No extensions selected.'
  if [[ "$selection_value" == a || "$selection_value" == A ]]; then
    selection_mode='all'
  else
    IFS=',' read -r -a choices <<< "$selection_value"
    selection_value=''
    for choice in "${choices[@]}"; do
      [[ "$choice" =~ ^[0-9]+$ ]] || fail "Invalid menu choice '$choice'. Enter numbers separated by commas, or a for all."
      index=$((choice - 1))
      ((index >= 0 && index <= ${#PACKAGES[@]})) || fail "Menu choice '$choice' is out of range."
      if ((index == 0)); then
        package='pi-retry'
      else
        package=${PACKAGES[$((index - 1))]}
      fi
      [[ -z "$selection_value" ]] || selection_value+=','
      selection_value+="$package"
    done
    selection_mode='packages'
  fi
fi

selected=()
if [[ "$selection_mode" == all ]]; then
  selected=(pi-retry "${PACKAGES[@]}")
else
  IFS=',' read -r -a requested <<< "$selection_value"
  ((${#requested[@]} > 0)) || fail 'No extensions selected.'
  for name in "${requested[@]}"; do
    [[ -n "$name" ]] || fail 'The package list contains an empty name.'
    found=0
    [[ "$name" == pi-retry ]] && found=1
    for package in "${PACKAGES[@]}"; do
      [[ "$name" == "$package" ]] && found=1
    done
    ((found)) || fail "Unknown package '$name'. Choose from: pi-retry ${PACKAGES[*]}"
    duplicate=0
    for package in "${selected[@]}"; do
      [[ "$name" == "$package" ]] && duplicate=1
    done
    ((duplicate)) || selected+=("$name")
  done
  # The recovery plugin must register its boundary handler before watchdog.
  if [[ " ${selected[*]} " == *' watchdog '* && " ${selected[*]} " == *' pi-retry '* ]]; then
    ordered=(pi-retry)
    for package in "${selected[@]}"; do
      [[ "$package" == pi-retry ]] || ordered+=("$package")
    done
    selected=("${ordered[@]}")
  fi
fi

command -v pi >/dev/null 2>&1 || fail 'Could not find the pi command in PATH.'

failures=0
for name in "${selected[@]}"; do
  if [[ "$name" == pi-retry ]]; then
    source=$RETRY_SOURCE
  else
    source="$repo_root/packages/$name"
    if [[ ! -d "$source" ]]; then
      printf 'FAIL %s: package directory not found: %s\n' "$name" "$source" >&2
      failures=$((failures + 1))
      continue
    fi
  fi

  printf 'Installing %s%s...\n' "$name" "$([[ $local_install -eq 1 ]] && printf ' (project-local)')"
  if [[ $local_install -eq 1 ]]; then
    if pi install "$source" -l; then
      printf 'OK    %s\n' "$name"
    else
      status=$?
      printf 'FAIL  %s (pi install exited %d)\n' "$name" "$status" >&2
      failures=$((failures + 1))
    fi
  else
    if pi install "$source"; then
      printf 'OK    %s\n' "$name"
    else
      status=$?
      printf 'FAIL  %s (pi install exited %d)\n' "$name" "$status" >&2
      failures=$((failures + 1))
    fi
  fi
done

if [[ " ${selected[*]} " == *' watchdog '* ]]; then
  if [[ $local_install -eq 1 ]]; then
    settings_file="$PWD/.pi/settings.json"
  else
    settings_file="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/settings.json"
  fi
  printf '\nChecking watchdog configuration in %s\n' "$settings_file"
  if [[ ! -r "$settings_file" ]]; then
    printf 'WARN: Settings file is missing or unreadable; verify packages order and set piRetry.messageFreeRetries=true and piKit.watchdog.onError="stop".\n' >&2
  elif ! command -v node >/dev/null 2>&1; then
    printf 'WARN: Node.js is unavailable; cannot read settings. Verify pi-retry comes before watchdog, and check piRetry.messageFreeRetries=true plus piKit.watchdog.onError="stop".\n' >&2
  else
    node -e '
const fs = require("node:fs");
try {
  const settings = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const packages = Array.isArray(settings.packages) ? settings.packages : [];
  const retryAt = packages.findIndex((value) => typeof value === "string" && /pi-retry/i.test(value));
  const watchdogAt = packages.findIndex((value) => typeof value === "string" && (/pi-kit-watchdog/i.test(value) || /\/packages\/watchdog(?:$|[?#])/.test(value)));
  if (retryAt >= 0 && watchdogAt >= 0) {
    if (retryAt < watchdogAt) console.log("OK: pi-retry is listed before watchdog.");
    else console.error("WARN: pi-retry must appear before watchdog in packages; reorder settings manually.");
  } else {
    console.log("INFO: pi-retry and watchdog are not both registered in this settings file.");
  }
  let needsConfig = false;
  if (settings.piRetry?.messageFreeRetries === true) console.log("OK: piRetry.messageFreeRetries is true.");
  else {
    console.error("WARN: Set piRetry.messageFreeRetries to true for pi-retry + watchdog coexistence.");
    needsConfig = true;
  }
  if (settings.piKit?.watchdog?.onError === "stop") console.log("OK: piKit.watchdog.onError is stop.");
  else {
    console.error("WARN: Set piKit.watchdog.onError to stop for pi-retry + watchdog coexistence.");
    needsConfig = true;
  }
  if (needsConfig) {
    console.log("Add or merge this JSON in settings.json:");
    console.log(JSON.stringify({
      piRetry: { messageFreeRetries: true },
      piKit: { watchdog: { onError: "stop" } }
    }, null, 2));
  }
} catch (error) {
  console.error(`WARN: Could not parse settings JSON (${error.message}); verify plugin order and required settings manually.`);
  process.exitCode = 1;
}
' "$settings_file" || failures=$((failures + 1))
  fi
fi

if ((failures)); then
  printf '\nDeployment finished with %d failure(s).\n' "$failures" >&2
  exit 1
fi
printf '\nDeployment finished successfully. Installed %d package(s).\n' "${#selected[@]}"
