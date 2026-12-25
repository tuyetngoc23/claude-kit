#!/usr/bin/env bash
# Installs or updates ckit in Claude Code config dirs, from this checkout unless --github is given or ckit has another source.
# Usage: ./install.sh [--local | --github <owner>/claude-kit] [--config-dir <dir>]... [--antigravity]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE="$HERE"
MODE=local
CONFIG_DIRS=()
ANTIGRAVITY=0
FAILED=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local) MODE=local; shift ;;
    --github) MODE=github; SOURCE="$2"; shift 2 ;;
    --config-dir) CONFIG_DIRS+=("$2"); shift 2 ;;
    --antigravity) ANTIGRAVITY=1; shift ;;
    -h|--help) sed -n '2,3p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ ${#CONFIG_DIRS[@]} -eq 0 ]] && CONFIG_DIRS=("${CLAUDE_CONFIG_DIR:-$HOME/.claude}")
# Claude Code reads ~/.claude.json (trusted folders, MCP servers, account) only while CLAUDE_CONFIG_DIR
# is unset, so ~/.claude is set up without it, unless this shell itself points it at ~/.claude.
STARTED_WITH="${CLAUDE_CONFIG_DIR:-}"
real_dir() { (cd "$1" 2>/dev/null && pwd -P) || printf '%s\n' "${1%/}"; }
plain_claude_dir() {
  local default
  default="$(real_dir "$HOME/.claude")"
  [[ "$(real_dir "$1")" == "$default" ]] || return 1
  [[ -z "$STARTED_WITH" || "$(real_dir "$STARTED_WITH")" != "$default" ]]
}

node_major="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "$node_major" -lt 20 ]]; then echo "node >= 20 required (found $(node -v))" >&2; exit 1; fi
command -v claude >/dev/null || { echo "claude CLI not found on PATH" >&2; exit 1; }
CLAUDE_VERSION="$(claude --version)"
echo "claude $CLAUDE_VERSION"

# Adds what ckit needs to a JSON file the user owns and keeps everything else in it. A file that
# is not a JSON object is left alone: writing it back would drop what the user had there.
merge_json() {
  node - "$@" <<'JS'
const fs = require('node:fs');
const path = require('node:path');
// `extra`: the version of Claude Code for the settings, the skills folder for the skills list.
const [kind, file, extra] = process.argv.slice(2);
const stop = (reason) => {
  console.error(`install.sh: ${file}: ${reason}; left as it is. Fix it and run install.sh again.`);
  process.exit(1);
};
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const object = (owner, key) => {
  owner[key] ??= {};
  if (!isObject(owner[key])) stop(`"${key}" is not an object`);
  return owner[key];
};
const list = (owner, key) => {
  owner[key] ??= [];
  if (!Array.isArray(owner[key])) stop(`"${key}" is not a list`);
  return owner[key];
};
let text = '';
try {
  text = fs.readFileSync(file, 'utf8');
} catch (error) {
  if (error.code !== 'ENOENT') stop(`it cannot be read (${error.code})`);
}
let data = {};
try {
  if (text.trim()) data = JSON.parse(text);
} catch (error) {
  stop(`it is not valid JSON (${error.message})`);
}
if (!isObject(data)) stop('it is not a JSON object');
const before = JSON.stringify(data);
if (kind === 'settings') {
  const allow = list(object(data, 'permissions'), 'allow');
  if (!allow.includes('Bash(ckit *)')) allow.push('Bash(ckit *)');
  const env = object(data, 'env');
  env.GIT_OPTIONAL_LOCKS ??= '0';
  // Claude Code before 2.1.345 drops a modelPicker row for opusplan, so the row is this custom
  // option, which it matches by its exact value. A custom row the user set stays.
  const ROW_TEXT = 'Use Opus in plan mode, Sonnet otherwise';
  if (env.ANTHROPIC_CUSTOM_MODEL_OPTION === undefined) {
    env.ANTHROPIC_CUSTOM_MODEL_OPTION = 'opusplan';
    env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME ??= 'Opus Plan Mode';
    env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION ??= ROW_TEXT;
  } else if (env.ANTHROPIC_CUSTOM_MODEL_OPTION !== 'opusplan') {
    console.log(
      `kept ${file}: env.ANTHROPIC_CUSTOM_MODEL_OPTION is "${env.ANTHROPIC_CUSTOM_MODEL_OPTION}", so /model shows that row instead of Opus Plan Mode`,
    );
  } else if (
    env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION ===
    `${ROW_TEXT} (ckit: add /advisor fable for fable-plan)`
  ) {
    // ckit wrote that text while it had presets with an advisor, which Claude Code is retiring.
    env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION = ROW_TEXT;
    console.log(
      `changed the text of the Opus Plan Mode row in ${file}: it no longer names the advisor, which Claude Code has deprecated`,
    );
  }
  // ckit refuses a commit that credits an AI agent, so Claude Code is told to ask for no such
  // line. What the user set stays. An older Claude Code does not know `sessionUrl` (2.1.183).
  const [major = 0, minor = 0, patch = 0] = String(extra ?? '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  const sessionUrl = major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 183)));
  const set = data.attribution;
  if (set === undefined) {
    data.attribution = { commit: '', pr: '', ...(sessionUrl ? { sessionUrl: false } : {}) };
    console.log(
      `set "attribution" in ${file}: Claude Code no longer asks Claude to credit itself in commits and pull requests`,
    );
  } else if (set !== false && !(isObject(set) && set.commit === '' && set.pr === '')) {
    console.log(
      `kept ${file}: "attribution" is set, so Claude Code still asks Claude for a line that credits it; ckit refuses a commit with such a line unless the repository allows it (policy.agentAttribution)`,
    );
  }
} else {
  const entries = list(data, 'entries');
  if (!entries.some((entry) => entry?.path === extra)) entries.push({ path: extra });
}
if (text.trim() && JSON.stringify(data) === before) {
  console.log(`unchanged ${file}`);
} else {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  console.log(`updated ${file}`);
}
JS
}

for dir in "${CONFIG_DIRS[@]}"; do
  if plain_claude_dir "$dir"; then
    echo "== $dir (plain claude: CLAUDE_CONFIG_DIR unset)"
    unset CLAUDE_CONFIG_DIR
  else
    echo "== $dir"
    export CLAUDE_CONFIG_DIR="$dir"
  fi
  marketplaces="$(claude plugin marketplace list 2>/dev/null || true)"
  if grep -q ckit <<<"$marketplaces"; then
    # An existing marketplace keeps its source, so say when a local run does not read this checkout.
    current="$(awk '$NF == "ckit" { found = 1; next } found && /Source:/ { sub(/^ *Source: */, ""); print; exit }' <<<"$marketplaces")"
    if [[ $MODE == local && -n "$current" && "$current" != *"($HERE)"* ]]; then
      echo "note: ckit here comes from $current, not from this checkout; it gets what that source offers."
      echo "      To switch, run 'claude plugin marketplace remove ckit' for this config dir, then ./install.sh."
    fi
    # A catalog fetched before a release would make the update below keep the older version.
    claude plugin marketplace update ckit || FAILED=1
  else
    claude plugin marketplace add "$SOURCE"
  fi
  claude plugin install ckit@ckit --scope user
  # Install keeps a copy that is already there. Update fetches the newer one from GitHub; for a
  # checkout, which Claude Code reads in place, it only records the version the checkout has now.
  claude plugin update ckit@ckit --scope user || FAILED=1
  merge_json settings "$dir/settings.json" "$CLAUDE_VERSION" || FAILED=1
  claude plugin list | grep -i ckit || true
done

mkdir -p "$HOME/.local/bin"
ln -sfn "$HERE/plugins/ckit/bin/ckit" "$HOME/.local/bin/ckit"
echo "linked ~/.local/bin/ckit"
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) echo "~/.local/bin is not on PATH: add it to call ckit in a terminal (sessions do not need it)" ;;
esac

if [[ $ANTIGRAVITY -eq 1 ]]; then
  merge_json skills "$HOME/.gemini/config/skills.json" "$HERE/plugins/ckit/skills" || FAILED=1
fi

# The herdr profile changes herdr's own config, so it is only pointed to: applying it asks first.
if command -v herdr >/dev/null; then
  echo "herdr found: ckit has an optional herdr profile (ckit herdr status, ckit herdr apply)"
fi

if [[ $FAILED -ne 0 ]]; then
  echo "done, except for what is reported above" >&2
  exit 1
fi
echo "done"
