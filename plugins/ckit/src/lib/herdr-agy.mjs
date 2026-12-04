// The Antigravity side of the herdr profile: a named block in its global hooks.json and the
// script that block runs. `off` removes both, unless the user has changed them since.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isPlainObject } from './config.mjs';
import { readState, RULES_DIR, saveState } from './herdr-profile.mjs';
import { serialize, SettingsError } from './model-presets.mjs';
import { shellQuote, shortHash } from './root.mjs';

const BLOCK = 'ckit-herdr';

export function agyPaths(home = os.homedir()) {
  const dir = path.join(home, '.gemini', 'config');
  return {
    dir,
    hooks: path.join(dir, 'hooks.json'),
    script: path.join(dir, 'hooks', 'ckit-herdr-labels.sh'),
  };
}

const scriptText = () => fs.readFileSync(path.join(RULES_DIR, 'agy-labels.sh'), 'utf8');

// Antigravity starts a hook in the folder of hooks.json, not in ckit's: the path is absolute.
function blockFor(script) {
  const fill = (value) => {
    if (typeof value === 'string') return value.replace('{script}', shellQuote(script));
    if (Array.isArray(value)) return value.map(fill);
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]));
  };
  return fill(JSON.parse(fs.readFileSync(path.join(RULES_DIR, 'agy-hooks.json'), 'utf8')));
}

function readHooks(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT')
      throw new SettingsError(`${file}: it cannot be read (${error.code})`);
  }
  let data = {};
  try {
    if (text.trim()) data = JSON.parse(text);
  } catch (error) {
    throw new SettingsError(`${file}: it is not valid JSON (${error.message})`);
  }
  if (!isPlainObject(data)) throw new SettingsError(`${file}: it is not a JSON object`);
  return { text, data };
}

// A file that is already there keeps its mode; `mode` is for one this creates.
function write(file, text, mode) {
  const tmp = `${file}.ckit-${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const current = fs.statSync(file, { throwIfNoEntry: false })?.mode;
    fs.writeFileSync(tmp, text, { mode: current === undefined ? mode : current & 0o777 });
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw new SettingsError(`${file}: it cannot be written (${error.code ?? error.message})`);
  }
}

// The order of keys does not count: a program that rewrites hooks.json may sort them.
const same = isDeepStrictEqual;

export function agyStatus({ home } = {}) {
  const { dir, hooks, script } = agyPaths(home);
  if (!fs.existsSync(dir)) return { dir, hooks, present: false, installed: false };
  try {
    const installed = same(readHooks(hooks).data[BLOCK], blockFor(script));
    return { dir, hooks, present: true, installed: installed && fs.existsSync(script) };
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    return { dir, hooks, present: true, installed: false, error: error.message };
  }
}

export function installAgyHooks({ home } = {}) {
  const { dir, hooks, script } = agyPaths(home);
  if (!fs.existsSync(dir)) return { hooks, skipped: true };
  const { text, data } = readHooks(hooks);
  const block = blockFor(script);
  const body = scriptText();
  const changed = !same(data[BLOCK], block);
  // The record goes first: a block in hooks.json without one could not be told from the user's.
  saveState((state) => {
    const created = state.agy ? state.agy.created : text === '';
    state.agy = { hooks, script, block, scriptHash: shortHash(body), created };
  });
  write(script, body, 0o755);
  if (changed) write(hooks, serialize({ ...data, [BLOCK]: block }, text), 0o644);
  return { hooks, changed };
}

export function removeAgyHooks() {
  const record = readState().agy;
  if (!record) return { recorded: false };
  const { text, data } = readHooks(record.hooks);
  const kept = [];
  // A block the user has changed still runs the script, so both stay.
  if (BLOCK in data && !same(data[BLOCK], record.block)) kept.push(record.hooks);
  else {
    const rest = { ...data };
    delete rest[BLOCK];
    if (record.created && !Object.keys(rest).length) fs.rmSync(record.hooks, { force: true });
    else if (BLOCK in data) write(record.hooks, serialize(rest, text), 0o644);
    if (scriptChanged(record)) kept.push(record.script);
    else fs.rmSync(record.script, { force: true });
  }
  saveState((state) => {
    delete state.agy;
  });
  return { recorded: true, hooks: record.hooks, kept };
}

function scriptChanged({ script, scriptHash }) {
  try {
    return shortHash(fs.readFileSync(script, 'utf8')) !== scriptHash;
  } catch {
    return false;
  }
}
