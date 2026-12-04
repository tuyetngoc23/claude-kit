// The aliases of the user's shell, as Claude Code saved them for the Bash tool. `gp` runs
// `git push` there, so the guard has to read a command the way that shell will.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SNAPSHOT = /^snapshot-[a-z]+-(\d+)-.*\.sh$/;
// `alias -g` and `alias -s` of zsh do not stand in command position; they are left out.
const ALIAS = /^alias (?:-- )?([^\s=]+)=(.*)$/gm;
const MAX_BYTES = 4 * 1024 * 1024;

export function snapshotsDir(env = process.env) {
  const config = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(config, 'shell-snapshots');
}

// Every session of one user saves the same profile, so the newest snapshot speaks for all.
export function readAliases(dir = snapshotsDir()) {
  const aliases = new Map();
  const file = newestSnapshot(dir);
  if (!file) return aliases;
  let text;
  try {
    if (fs.statSync(file).size > MAX_BYTES) return aliases;
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return aliases;
  }
  for (const [, name, raw] of text.matchAll(ALIAS)) {
    const value = unquote(raw.trim());
    if (value) aliases.set(name, value);
  }
  return aliases;
}

// Reads the snapshot at the first question only: most commands start with a known program.
export function aliasLookup(dir = snapshotsDir()) {
  let aliases = null;
  return (name) => {
    aliases ??= readAliases(dir);
    return aliases.get(name);
  };
}

function newestSnapshot(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    const stamp = Number(SNAPSHOT.exec(name)?.[1]);
    if (stamp && (!best || stamp > best.stamp)) best = { name, stamp };
  }
  return best ? path.join(dir, best.name) : null;
}

// The value as the shell stores it: quoted parts joined, `'\''` for a quote inside. Null for a
// form this does not read (`$'…'`), so that such an alias is not half understood.
function unquote(raw) {
  if (raw.startsWith("$'")) return null;
  let out = '';
  for (let i = 0; i < raw.length;) {
    if (raw[i] === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end < 0) return null;
      out += raw.slice(i + 1, end);
      i = end + 1;
    } else if (raw[i] === '\\' && i + 1 < raw.length) {
      out += raw[i + 1];
      i += 2;
    } else out += raw[i++];
  }
  return out.trim() || null;
}
