#!/bin/sh
# Agent Walkthrough installer.
#
#   curl -fsSL https://raw.githubusercontent.com/MathiasDierickx/agent-walkthrough/main/install.sh | sh
#
# Installs the VS Code extension (latest release, sha256-checked) and the Claude Code
# plugin, then runs `wt doctor`. Safe to run again: it updates both.
#
# Options (after `sh -s --` when piped):
#   --extension-only   only the VS Code extension (e.g. on the laptop when the agent runs on a server)
#   --plugin-only      only the Claude Code plugin (e.g. on that server)
set -eu

# everything runs from main(), called on the last line: piped through `curl | sh`, the
# shell reads the whole script first, so no command can swallow the rest of it from stdin
main() {
REPO="MathiasDierickx/agent-walkthrough"
MARKET="agent-walkthrough"
PLUGIN="walkthrough@$MARKET"
MAC_CODE="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"

want_ext=1 want_plugin=1
for a in "$@"; do
  case "$a" in
    --extension-only) want_plugin=0 ;;
    --plugin-only) want_ext=0 ;;
    -h|--help) sed -n '2,12p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

if [ -t 1 ]; then G='\033[32m' R='\033[31m' N='\033[0m'; else G='' R='' N=''; fi
ok()   { printf "  ${G}✓${N} %s\n" "$*"; }
bad()  { printf "  ${R}✗${N} %s\n" "$*"; problems=$((problems + 1)); }
note() { printf '  · %s\n' "$*"; }
problems=0

hint() {   # how to install a missing command on this system
  if [ "$(uname)" = Darwin ]; then echo "brew install $1"
  elif command -v apt-get >/dev/null 2>&1; then echo "sudo apt-get install -y $1"
  elif command -v dnf >/dev/null 2>&1; then echo "sudo dnf install -y $1"
  else echo "install $1 with your package manager"; fi
}

echo "Agent Walkthrough installer"

echo "Requirements"
command -v curl >/dev/null 2>&1 && ok "curl" || bad "curl missing: $(hint curl)"
if [ "$want_plugin" = 1 ]; then
  for c in python3 git; do
    if command -v "$c" >/dev/null 2>&1; then ok "$c"; else bad "$c missing: $(hint "$c")"; fi
  done
  command -v gh >/dev/null 2>&1 && ok "gh (for PR reviews)" || note "gh not found: only needed for PR reviews ($(hint gh))"
fi

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

if [ "$want_ext" = 1 ]; then
  echo "VS Code extension"
  code_cli=""
  if [ -n "${CODE_CLI:-}" ]; then code_cli="$CODE_CLI"
  elif command -v code >/dev/null 2>&1; then code_cli="code"
  elif [ -x "$MAC_CODE" ]; then code_cli="$MAC_CODE"; fi
  if [ -z "$code_cli" ]; then
    bad "VS Code's 'code' command not found. Install VS Code (https://code.visualstudio.com), or in VS Code run 'Shell Command: Install code command in PATH', then run this again"
  else
    tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
    meta="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest")" || meta=""
    url="$(printf '%s' "$meta" | python3 -c 'import json,sys; a=[x for x in json.load(sys.stdin)["assets"] if x["name"].endswith(".vsix")]; print(a[0]["browser_download_url"], a[0].get("digest","").replace("sha256:",""), a[0]["name"])' 2>/dev/null || true)"
    set -- $url
    if [ $# -lt 3 ]; then
      bad "could not read the latest release of $REPO (offline, or GitHub rate limit?)"
    elif ! curl -fsSL -o "$tmp/$3" "$1"; then
      bad "download failed: $1"
    elif [ -n "$2" ] && [ "$(sha256 "$tmp/$3")" != "$2" ]; then
      bad "checksum mismatch for $3: not installed"
    elif out="$("$code_cli" --install-extension "$tmp/$3" --force 2>&1)"; then
      ok "installed $3 ($code_cli)"
    else
      bad "VS Code could not install $3: $(printf '%s' "$out" | tail -1)"
    fi
  fi
fi

if [ "$want_plugin" = 1 ]; then
  echo "Claude Code plugin"
  if ! command -v claude >/dev/null 2>&1; then
    bad "Claude Code ('claude') not found: https://docs.claude.com/en/docs/claude-code/setup, then run this again"
  else
    if claude plugin marketplace list </dev/null 2>/dev/null | grep -q "$MARKET"; then
      claude plugin marketplace update "$MARKET" </dev/null >/dev/null 2>&1 || true
    else
      claude plugin marketplace add "$REPO" </dev/null >/dev/null 2>&1 || bad "could not add the marketplace $REPO"
    fi
    if claude plugin list </dev/null 2>/dev/null | grep -q "$PLUGIN"; then
      action=update done=updated
    else
      action=install done=installed
    fi
    if claude plugin "$action" "$PLUGIN" </dev/null >/dev/null 2>&1; then
      ver="$(claude plugin list </dev/null 2>/dev/null | grep -A1 "$PLUGIN" | sed -n 's/.*Version: *//p' | head -1)"
      ok "plugin $PLUGIN ${ver:+$ver }$done (skills walkthrough and human-review)"
      note "updates: turn on auto-update in /plugin → Marketplaces → $MARKET"
    else
      bad "could not $action the plugin $PLUGIN"
    fi
  fi
fi

if [ "$want_plugin" = 1 ] && command -v python3 >/dev/null 2>&1; then
  wt="$(ls -d "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/plugins/cache/$MARKET/walkthrough/*/skills/walkthrough/wt 2>/dev/null | sort -V | tail -1)"
  if [ -n "$wt" ]; then
    echo "Check (wt doctor)"
    python3 "$wt" doctor </dev/null 2>&1 | sed 's/^/  /' || problems=$((problems + 1))
  fi
fi

echo
if [ "$problems" = 0 ]; then
  echo "Ready. Try it: ask Claude \"walk me through the last commit\"."
  echo "VS Code on another machine than the agent? See https://github.com/$REPO#agent-on-another-machine"
else
  echo "$problems problem(s) above; fix them and run the installer again."
  exit 1
fi
}

main "$@"
