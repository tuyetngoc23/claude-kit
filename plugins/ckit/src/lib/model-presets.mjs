// Model presets: named pairs of Claude Code settings that decide which model plans, advises and
// implements. They live in a config directory's settings.json, with a record that undoes them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPlainObject, readJsonOrNull } from './config.mjs';
import { writeJson } from './memory.mjs';
import { canonical, STATE_DIR } from './root.mjs';

// Claude Code plans on Sonnet when the model setting is `haiku`, and on Opus when it is `opusplan`.
export const PRESETS = {
  'opus-plan': {
    settings: { model: 'haiku', advisorModel: 'opus' },
    roles: { plan: 'sonnet', advisor: 'opus', implement: 'haiku' },
  },
  'fable-plan': {
    settings: { model: 'opusplan', advisorModel: 'fable' },
    roles: { plan: 'opus', advisor: 'fable', implement: 'sonnet' },
  },
};
export const KEYS = ['model', 'advisorModel'];
export const STATE_FILE = path.join(STATE_DIR, 'model-presets.json');

// Set to anything, `0` included, these stop the feature-flag fetch that switches the advisor on.
const OFF_WHEN_SET = ['DISABLE_TELEMETRY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'];
const OFF_WHEN_ON = [
  'DO_NOT_TRACK',
  'DISABLE_GROWTHBOOK',
  'CLAUDE_CODE_DISABLE_ADVISOR_TOOL',
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
];
const MODEL_OVERRIDES = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
];
const CHANGES = new Set(['use', 'off']);
// For a guard that crashed and can no longer read the command properly.
export const MODEL_CHANGE = /\bckit\b[\s\S]*\bmodel\b[\s\S]*\b(use|off)\b/;
const ASK = {
  use: 'model preset: this writes `model` and `advisorModel` into the settings.json of the Claude config directory. New sessions start on that model, and sessions that are already open may get the advisor at once. `ckit model off` puts the earlier values back.',
  off: 'model preset: this puts back the `model` and `advisorModel` the settings.json of the Claude config directory had before `ckit model use`. Sessions that are already open may lose the advisor at once.',
};
const LITERAL =
  'model preset: write the preset name and the config directory literally (no variables or command substitution), so the user can see what this would change.';

export class SettingsError extends Error {}

export const defaultConfigDir = (env = process.env) =>
  env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

// One reading of `ckit model …` for the session guard and for the command itself, so the prompt
// the user answers always describes what the command then does.
export function modelCall(words) {
  const call = { words: [], dirs: [], help: false, unknown: null, dynamic: false };
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word.text === '--config-dir') {
      const dir = words[++i];
      call.dirs.push(dir?.text ?? '');
      call.dynamic ||= Boolean(dir?.dynamic);
    } else if (word.text === '--help' || word.text === '-h') call.help = true;
    else if (!word.dynamic && word.text.startsWith('-')) call.unknown ??= word.text;
    else {
      call.words.push(word);
      call.dynamic ||= Boolean(word.dynamic);
    }
  }
  const [action, ...rest] = call.words;
  return {
    ...call,
    action: action?.text ?? 'status',
    changes: Boolean(action?.dynamic) || CHANGES.has(action?.text),
    words: rest.map((word) => word.text),
  };
}

// The session guard's answer: looking is free, a change is the user's decision.
export function modelVerdict(call) {
  if (call.help || !call.changes) return null;
  if (call.dynamic) return { decision: 'deny', reason: LITERAL };
  return { decision: 'ask', reason: ASK[call.action] };
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// The record is keyed by the real file, so directories that share one settings.json share it.
// A directory that is not there is refused, not created: it is most likely a mistyped path.
export function settingsFile(dir) {
  const real = canonical(dir || '.');
  if (!dir || !isDirectory(real)) throw new SettingsError(`${dir || '(empty)'}: no such directory`);
  const file = path.join(real, 'settings.json');
  return fs.existsSync(file) ? canonical(file) : file;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw new SettingsError(`${file}: it cannot be read (${error.code})`);
  }
}

// The same stops as install.sh: a file that is not a plain JSON object is never rewritten,
// because writing it back would drop what the user had there.
export function readSettings(file) {
  const text = readText(file);
  let data = {};
  try {
    if (text.trim()) data = JSON.parse(text);
  } catch (error) {
    throw new SettingsError(`${file}: it is not valid JSON (${error.message})`);
  }
  if (!isPlainObject(data)) throw new SettingsError(`${file}: it is not a JSON object`);
  for (const key of KEYS)
    if (key in data && typeof data[key] !== 'string')
      throw new SettingsError(`${file}: "${key}" is not a string`);
  return { text, data };
}

// Keeps the file's own indentation and final newline, so a diff shows the two keys and no more.
export function serialize(data, text) {
  const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? '  ';
  return `${JSON.stringify(data, null, indent)}${text && !text.endsWith('\n') ? '' : '\n'}`;
}

function writeText(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const mode = fs.statSync(file, { throwIfNoEntry: false })?.mode;
    fs.writeFileSync(tmp, text, mode === undefined ? undefined : { mode: mode & 0o777 });
    fs.renameSync(tmp, file);
  } catch (error) {
    forget(() => fs.rmSync(tmp, { force: true }));
    throw new SettingsError(`${file}: it cannot be written (${error.code ?? error.message})`);
  }
}

// Claude Code saves this file as well (a permission, a model pick). A save that lands between
// the read and the write is read once more and merged, instead of being overwritten.
function rewrite(file, change, beforeWrite = () => {}) {
  for (let attempt = 0; ; attempt++) {
    const { text, data } = readSettings(file);
    const outcome = change(data);
    const result = { ...outcome, file, before: pick(data), after: pick(outcome.next) };
    beforeWrite(result);
    if (JSON.stringify(outcome.next) === JSON.stringify(data)) return { ...result, changed: false };
    if (attempt === 0 && readText(file) !== text) continue;
    writeText(file, serialize(outcome.next, text));
    return { ...result, changed: true };
  }
}

const pick = (data) => Object.fromEntries(KEYS.map((key) => [key, data[key] ?? null]));

// Exact strings only: plan mode switches models for `haiku` and `opusplan` as written.
export const activePreset = (values) =>
  Object.keys(PRESETS).find((name) =>
    KEYS.every((key) => values[key] === PRESETS[name].settings[key]),
  ) ?? null;

// The file holds the records of every config directory, so one that cannot be read is never
// replaced by a fresh one.
function readState() {
  const state = readJsonOrNull(STATE_FILE);
  if (state === null) return { version: 1, files: {} };
  if (state.__error || !isPlainObject(state) || !isPlainObject(state.files))
    throw new SettingsError(
      `${STATE_FILE}: it cannot be read. It holds the values \`ckit model off\` puts back: fix it, or delete it to start without them`,
    );
  return state;
}

function saveRecord(file, record) {
  const state = readState();
  if (record) state.files[file] = record;
  else delete state.files[file];
  try {
    writeJson(STATE_FILE, state);
  } catch (error) {
    throw new SettingsError(`${STATE_FILE}: it cannot be written (${error.code ?? error.message})`);
  }
}

export function applyPreset(dir, name) {
  const { settings } = PRESETS[name];
  const file = settingsFile(dir);
  const earlier = readState().files[file];
  const change = (data) => {
    // A value ckit wrote is not the user's choice: what was there before it stays on record.
    const previous = Object.fromEntries(
      KEYS.map((key) => [
        key,
        earlier && data[key] === earlier.wrote?.[key]
          ? (earlier.previous?.[key] ?? null)
          : (data[key] ?? null),
      ]),
    );
    const record = { preset: name, at: new Date().toISOString(), wrote: { ...settings }, previous };
    return { next: { ...data, ...settings }, record };
  };
  let recorded = false;
  try {
    // The record goes first: a preset in the settings without one could not be undone.
    return rewrite(file, change, ({ record }) => {
      saveRecord(file, record);
      recorded = true;
    });
  } catch (error) {
    if (recorded) forget(() => saveRecord(file, earlier));
    throw error;
  }
}

// Cleaning up after a failed write must not hide that failure behind one of its own.
function forget(undo) {
  try {
    undo();
  } catch {
    // the first failure is the one to report
  }
}

export function removePreset(dir) {
  const file = settingsFile(dir);
  const record = readState().files[file];
  const result = rewrite(file, (data) => {
    const next = { ...data };
    const kept = [];
    for (const key of KEYS) {
      if (!record) {
        if (activePreset(data)) delete next[key];
      } else if (data[key] !== record.wrote?.[key]) kept.push(key);
      else if (record.previous?.[key] == null) delete next[key];
      else next[key] = record.previous[key];
    }
    return { next, kept, preset: record?.preset ?? activePreset(data), recorded: Boolean(record) };
  });
  if (record) saveRecord(file, null);
  return result;
}

const isSet = (value) => value !== undefined && String(value) !== '';
const isOn = (value) => isSet(value) && !/^(0|false|no|off)$/i.test(String(value).trim());

function found(names, test, sources) {
  return names.flatMap((name) => {
    const source = sources.find(([, vars]) => test(vars[name]));
    return source ? [{ name, source: source[0] }] : [];
  });
}

// The advisor fails silently: Claude Code shows a notice and works on without it. These are the
// switches that cause it, and the variables that put another model in place of the preset's.
export function environmentNotes(settingsEnv, env = process.env) {
  const sources = [
    ['environment', env],
    ['settings.json env', isPlainObject(settingsEnv) ? settingsEnv : {}],
  ];
  return {
    blockers: [...found(OFF_WHEN_SET, isSet, sources), ...found(OFF_WHEN_ON, isOn, sources)],
    overrides: found(MODEL_OVERRIDES, isSet, sources),
  };
}

export function presetStatus(dir, env = process.env) {
  let file = dir;
  try {
    file = settingsFile(dir);
    const { data } = readSettings(file);
    const record = readState().files[file] ?? null;
    const values = pick(data);
    const drift = record ? KEYS.filter((key) => data[key] !== record.wrote?.[key]) : [];
    return {
      file,
      values,
      record,
      drift,
      active: activePreset(data),
      ...environmentNotes(data.env, env),
    };
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    return { file, error: error.message };
  }
}

export const shown = (value) => (value == null ? '(unset)' : value);

export function describeStatus(status) {
  if (status.error) return `unreadable (${status.error})`;
  const { values, record, drift, active } = status;
  if (record && drift.length)
    return `${record.preset}, changed since: ${drift.map((key) => `${key} is ${shown(values[key])}`).join(', ')}`;
  if (active) return record ? active : `${active} (not set through ckit)`;
  return `none (model ${shown(values.model)}, advisorModel ${shown(values.advisorModel)})`;
}

export function recordedFiles() {
  try {
    return Object.keys(readState().files);
  } catch {
    return [];
  }
}
