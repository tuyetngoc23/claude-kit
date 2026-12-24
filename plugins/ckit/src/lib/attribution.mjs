// Claude Code's own `attribution` setting: with it unset, Claude Code tells Claude to end a
// commit with a line that credits it, which ckit's git rules then refuse.
import fs from 'node:fs';
import path from 'node:path';

// What install.sh writes. The object form is read by every version; `false` only by newer ones.
export const ATTRIBUTION_OFF = Object.freeze({ commit: '', pr: '', sessionUrl: false });

// `state`: off (no line is asked for), unset, on (the user set a text of their own), or
// unreadable (settings.json is no JSON object).
export function attributionState(configDir, files = fs) {
  const file = path.join(configDir, 'settings.json');
  let settings;
  try {
    settings = JSON.parse(files.readFileSync(file, 'utf8'));
  } catch (error) {
    return { file, state: error.code === 'ENOENT' ? 'unset' : 'unreadable' };
  }
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings))
    return { file, state: 'unreadable' };
  const value = settings.attribution;
  if (value === undefined) return { file, state: 'unset' };
  const off =
    value === false ||
    (value !== null && typeof value === 'object' && value.commit === '' && value.pr === '');
  return { file, state: off ? 'off' : 'on' };
}

export function describeAttribution({ file, state }) {
  const text = {
    off: 'off: Claude Code asks for no line that credits Claude',
    unset:
      'not set: Claude Code still tells Claude to sign commits and pull requests, and ckit refuses such a commit; install.sh turns it off',
    on: 'set by you: Claude Code tells Claude to add that text, and ckit refuses a commit that credits an agent',
    unreadable: 'unknown: the file is no JSON object',
  }[state];
  return `attribution ${text} · ${file}`;
}
