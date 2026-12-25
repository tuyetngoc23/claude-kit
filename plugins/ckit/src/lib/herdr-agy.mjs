// The Antigravity side of the herdr profile: a named block in its global hooks.json, the script
// that block runs, and a block in the shell startup file. `off` removes what nobody has changed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { serialize, SettingsError } from './claude-settings.mjs';
import { isPlainObject } from './config.mjs';
import { readState, readText, RULES_DIR, saveState } from './herdr-profile.mjs';
import { shellQuote, shortHash, STATE_DIR } from './root.mjs';
import { shellBlock, shellFile } from './shell-block.mjs';

const BLOCK = 'ckit-herdr';
// Where the script keeps the tool calls that have started and not ended.
const OPEN_CALLS = path.join(STATE_DIR, 'herdr', 'agy');
// From this version on, a hook that answers {} before a tool leaves the tool to the usual
// permission checks. The versions before it took {} for a refusal.
const ASKS_FROM = [1, 5, 30];
// A value that is set already stays: it is how a user switches the signal off for one program.
export const SIGNAL_LINE =
  'if [ "${HERDR_ENV:-}" = 1 ]; then export AGY_CLI_OSC94="${AGY_CLI_OSC94:-on}"; fi';
const SIGNAL = shellBlock('agy-signal', [
  '# Antigravity tells its terminal when it waits for you; in a herdr pane it must be asked to.',
  SIGNAL_LINE,
]);

export function agyPaths(home = os.homedir()) {
  const dir = path.join(home, '.gemini', 'config');
  return {
    dir,
    hooks: path.join(dir, 'hooks.json'),
    script: path.join(dir, 'hooks', 'ckit-herdr-labels.sh'),
  };
}

export const agyHere = (home) => fs.existsSync(agyPaths(home).dir);

const scriptText = () => fs.readFileSync(path.join(RULES_DIR, 'agy-labels.sh'), 'utf8');

// Null when the CLI is not on PATH or does not answer.
function agyVersion(env) {
  const run = spawnSync('agy', ['--version'], { env, encoding: 'utf8', timeout: 10_000 });
  const found = run.error || run.status !== 0 ? null : /(\d+)\.(\d+)\.(\d+)/.exec(run.stdout);
  return found ? found.slice(1).map(Number) : null;
}

function asksAsUsual(version) {
  if (!version) return false;
  for (const [place, least] of ASKS_FROM.entries())
    if (version[place] !== least) return version[place] > least;
  return true;
}

// Antigravity starts a hook in the folder of hooks.json, not in ckit's: the path is absolute.
// Without `everyTool` the block leaves the tools alone, and with them the permission labels.
function blockFor(script, everyTool = true) {
  const fill = (value) => {
    if (typeof value === 'string') return value.replace('{script}', shellQuote(script));
    if (Array.isArray(value)) return value.map(fill);
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]));
  };
  const block = fill(JSON.parse(fs.readFileSync(path.join(RULES_DIR, 'agy-hooks.json'), 'utf8')));
  if (!everyTool) delete block.PreToolUse;
  return block;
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
export function write(file, text, mode) {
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

// `partial` is the block without the hook before a tool; `older` is a block an earlier ckit wrote.
export function agyStatus({ home } = {}) {
  const { dir, hooks, script } = agyPaths(home);
  if (!fs.existsSync(dir)) return { dir, hooks, present: false, installed: false };
  try {
    const block = readHooks(hooks).data[BLOCK];
    const partial = same(block, blockFor(script, false));
    const installed = (partial || same(block, blockFor(script))) && fs.existsSync(script);
    const older = !installed && block !== undefined && same(block, readState().agy?.block);
    return { dir, hooks, present: true, installed, partial: installed && partial, older };
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    return { dir, hooks, present: true, installed: false, error: error.message };
  }
}

export function installAgyHooks({ home, env = process.env } = {}) {
  const { dir, hooks, script } = agyPaths(home);
  if (!fs.existsSync(dir)) return { hooks, skipped: true };
  const { text, data } = readHooks(hooks);
  const version = agyVersion(env);
  const partial = !asksAsUsual(version);
  const block = blockFor(script, !partial);
  const body = scriptText();
  const newBlock = !same(data[BLOCK], block);
  const newScript = readText(script) !== body;
  // The record goes first: a block in hooks.json without one could not be told from the user's.
  saveState((state) => {
    const created = state.agy ? state.agy.created : text === '';
    state.agy = { hooks, script, block, scriptHash: shortHash(body), created };
  });
  if (newScript) write(script, body, 0o755);
  if (newBlock) write(hooks, serialize({ ...data, [BLOCK]: block }, text), 0o644);
  const changed = newBlock || newScript;
  return { hooks, changed, had: BLOCK in data, partial, version: version?.join('.') ?? null };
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
    fs.rmSync(OPEN_CALLS, { recursive: true, force: true });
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

export function agySignal({ env = process.env, home } = {}) {
  const file = shellFile(env, home);
  return { file, on: Boolean(file) && SIGNAL.has(file) };
}

// A shell that is not zsh or bash has no file here: the caller shows the line to add by hand.
export function setAgySignal(on, { env = process.env, home } = {}) {
  const file = shellFile(env, home);
  const had = Boolean(file) && SIGNAL.has(file);
  return { file, had, changed: Boolean(file) && SIGNAL.set(file, on) };
}
