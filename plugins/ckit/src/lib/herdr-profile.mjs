// ckit's herdr profile: common settings and sidebar rows per agent, written into herdr's
// config.toml with the user's consent. What was there before is recorded, so `off` can undo it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPlainObject, readJsonOrNull } from './config.mjs';
import { onPath } from './installs.mjs';
import { writeJson } from './memory.mjs';
import { SettingsError } from './model-presets.mjs';
import { canonical, shortHash, STATE_DIR } from './root.mjs';
import { TomlError, tomlGet, tomlRemove, tomlSet, tomlValue } from './toml-edit.mjs';

export const STATE_FILE = path.join(STATE_DIR, 'herdr.json');
export const RULES_DIR = fileURLToPath(new URL('../../config/herdr/', import.meta.url));
export const COLORS = ['truecolor', 'ansi'];

const ROWS_TABLE = ['ui', 'sidebar', 'agents', 'rows_by_agent'];
// herdr's own switch: set to false, it restores panes without the agents that ran in them.
const RESUMES = ['session', 'resume_agents_on_restore'];
const OFFER_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
const CHANGES = new Set(['apply', 'off']);
// For a guard that crashed and can no longer read the command properly.
export const HERDR_CHANGE = /\bckit\b[\s\S]*\bherdr\b[\s\S]*\b(apply|off|pane-colors)\b/;

const ASK = {
  apply:
    "herdr profile: this writes ckit's herdr settings (theme, sorting, toasts, sidebar rows for Claude and Antigravity) into herdr's config.toml. Where Antigravity is set up it adds three things: a hook block in Antigravity's hooks.json, a rules file for herdr (agent-detection/agy.toml: herdr's own rules for Antigravity with ckit's at the end), and a marked block in your shell startup file that sets AGY_CLI_OSC94=on inside herdr panes. It turns on two things in ckit's Claude hooks: the wait labels, and session restore, which tells herdr how to reopen each Claude session when it starts again. What was there before is recorded; `ckit herdr off` puts it back.",
  off: 'herdr profile: this puts back the herdr settings recorded before `ckit herdr apply`, removes the Antigravity hook block, the rules file for Antigravity and the block in your shell startup file, and turns the wait labels and session restore off.',
  'pane-colors':
    'herdr pane colors: this adds to, or removes from, your shell startup file a marked block that unsets COLORTERM inside herdr panes, so programs started there use 256 colors instead of 24-bit color.',
};
const LITERAL =
  'herdr profile: write the command literally (no variables or command substitution), so the user can see what this would change.';
const NO_HERDR = 'herdr is not on this machine (no `herdr` on PATH)';

const OFFER =
  "herdr profile (ckit): this machine runs herdr, and ckit's herdr profile is not applied: theme and sorting, sidebar rows for Claude and Antigravity, labels that say why a pane waits (question, plan approval, permission, background work), and Claude sessions that reopen when herdr starts again. At the start of your next reply, tell the user in one sentence and run `ckit herdr apply`: the permission prompt is their answer. If they decline, run `ckit herdr decline` and do not bring it up again. If the command is refused because the permission mode cannot ask, tell the user they can run `! ckit herdr apply` themselves.";
const RULES_CHANGED =
  "herdr profile (ckit): ckit's herdr rules changed since they were applied on this machine. Tell the user once: `ckit herdr status` shows what differs, and `ckit herdr apply` brings the machine up to date (it asks first).";
const RULES_BEHIND =
  "herdr profile (ckit): herdr has downloaded newer rules for Antigravity than the ones ckit's rules file was built from, and that file hides them. Tell the user once: `ckit herdr apply` builds it again from the newer rules (it asks first).";

// The same word reader as `ckit model`: the session guard and the command must agree on a call.
export function herdrCall(words) {
  const call = { words: [], colors: null, help: false, unknown: null, dynamic: false };
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word.text === '--colors') {
      const mode = words[++i];
      call.colors = mode?.text ?? '';
      call.dynamic ||= Boolean(mode?.dynamic);
    } else if (word.text === '--help' || word.text === '-h') call.help = true;
    else if (!word.dynamic && word.text.startsWith('-')) call.unknown ??= word.text;
    else {
      call.words.push(word);
      call.dynamic ||= Boolean(word.dynamic);
    }
  }
  const [action, ...rest] = call.words;
  const name = action?.text ?? 'status';
  return {
    ...call,
    action: name,
    // `pane-colors` alone only reports; with a mode it edits the shell startup file.
    changes:
      Boolean(action?.dynamic) || CHANGES.has(name) || (name === 'pane-colors' && rest.length > 0),
    words: rest.map((word) => word.text),
  };
}

export function herdrVerdict(call) {
  if (call.help || !call.changes) return null;
  if (call.dynamic) return { decision: 'deny', reason: LITERAL };
  return { decision: 'ask', reason: ASK[call.action] };
}

export const herdrHere = (env = process.env) =>
  env.HERDR_ENV === '1' || Boolean(onPath('herdr', env));

export function herdr(args, env = process.env, extra = {}) {
  const options = { env: { ...env, ...extra }, encoding: 'utf8', timeout: 10_000 };
  let run = spawnSync(env.HERDR_BIN_PATH || 'herdr', args, options);
  // A pane keeps the path of the herdr that started it, which an update may have moved.
  if (run.error?.code === 'ENOENT' && env.HERDR_BIN_PATH) run = spawnSync('herdr', args, options);
  return {
    ok: !run.error && run.status === 0,
    missing: run.error?.code === 'ENOENT',
    out: run.stdout ?? '',
    text: `${run.stdout ?? ''}${run.stderr ?? ''}`.trim(),
  };
}

export function configFile(env = process.env) {
  let named = env.HERDR_CONFIG_PATH;
  if (!named) {
    const help = herdr(['--help'], env);
    if (help.missing) throw new SettingsError(NO_HERDR);
    named = /^Config:\s*(\S.*)$/m.exec(help.text)?.[1];
  }
  if (!named)
    throw new SettingsError('herdr does not say where its config file is; set HERDR_CONFIG_PATH');
  return canonical(path.resolve(named.trim().replace(/^~(?=\/|$)/, os.homedir())));
}

const readRules = (name) => JSON.parse(fs.readFileSync(path.join(RULES_DIR, name), 'utf8'));

// A file in agents/ is named after herdr's own id of the agent; any other name herdr refuses.
export const profileAgents = () =>
  fs
    .readdirSync(path.join(RULES_DIR, 'agents'))
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .sort();

// Changes whenever a rule file does, so a machine that applied an older set can be told.
export function rulesHash() {
  const walk = (dir) =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .flatMap((entry) => {
        const file = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(file) : [entry.name, fs.readFileSync(file, 'utf8')];
      });
  return shortHash(JSON.stringify(walk(RULES_DIR)));
}

// herdr takes a color in a rule as hex only, which a 256-color terminal cannot show: there the
// rule keeps its bold or dim, and a rule left with nothing but its match is dropped.
function cellFor(cell, sets, ansi) {
  if (typeof cell === 'string') return cell;
  const named = typeof cell.rules === 'string' ? sets[cell.rules] : cell.rules;
  const rules = (named ?? [])
    .map((rule) =>
      ansi ? Object.fromEntries(Object.entries(rule).filter(([key]) => key !== 'fg')) : rule,
    )
    .filter((rule) => Object.keys(rule).length > 1);
  return rules.length ? { ...cell, rules } : cell.token;
}

// A row per line, and a rule per line once a cell has several: the value stays readable.
function rowsText(rows, eol) {
  const rulesText = (rules) =>
    rules.length < 2
      ? tomlValue(rules)
      : `[${eol}${rules.map((rule) => `    ${tomlValue(rule)},${eol}`).join('')}  ]`;
  const cellText = (cell) =>
    typeof cell === 'string'
      ? tomlValue(cell)
      : `{ ${Object.entries(cell)
          .map(
            ([key, value]) => `${key} = ${key === 'rules' ? rulesText(value) : tomlValue(value)}`,
          )
          .join(', ')} }`;
  return `[${eol}${rows.map((row) => `  [${row.map(cellText).join(', ')}],${eol}`).join('')}]`;
}

// Every key of the profile in the order it is written; `raw` is the value as TOML text.
export function profileKeys(colors = 'truecolor', eol = '\n') {
  const common = readRules('common.json');
  const ansi = colors === 'ansi';
  const keys = Object.entries({ ...common.keys, ...(ansi ? common.ansi : {}) }).map(
    ([key, value]) => ({ key, target: key.split('.'), raw: tomlValue(value) }),
  );
  for (const agent of profileAgents()) {
    const rows = readRules(`agents/${agent}.json`).rows.map((row) =>
      row.map((cell) => cellFor(cell, common.rules, ansi)),
    );
    const target = [...ROWS_TABLE, agent];
    keys.push({ key: target.join('.'), target, raw: rowsText(rows, eol), rows: rows.length });
  }
  return keys;
}

// The file holds what `off` puts back, so one that cannot be read is never replaced.
export function readState() {
  const state = readJsonOrNull(STATE_FILE);
  if (state === null) return { version: 1, files: {} };
  if (state.__error || !isPlainObject(state) || !isPlainObject(state.files))
    throw new SettingsError(
      `${STATE_FILE}: it cannot be read. It holds what \`ckit herdr off\` puts back: fix it, or delete it to start without that record`,
    );
  return state;
}

export function saveState(change) {
  const state = readState();
  change(state);
  try {
    writeJson(STATE_FILE, state);
  } catch (error) {
    throw new SettingsError(`${STATE_FILE}: it cannot be written (${error.code ?? error.message})`);
  }
}

export function recordDecision(answer) {
  saveState((state) => {
    state.decision = { answer, at: new Date().toISOString() };
  });
}

// What the label hooks ask on every event: no record, or one that cannot be read, means off.
export function profileApplied() {
  return readJsonOrNull(STATE_FILE)?.decision?.answer === 'applied';
}

export function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new SettingsError(`${file}: it cannot be read (${error.code})`);
  }
}

// ckit's rules file for Antigravity is a copy of herdr's rules with its own at the end: once
// herdr downloads newer ones, the copy hides them until `apply` builds it again.
export function detectionBehind(state) {
  const from = state.detection?.from;
  if (!from) return false;
  try {
    return shortHash(fs.readFileSync(from.file, 'utf8')) !== from.hash;
  } catch {
    return false;
  }
}

function editing(file, edit) {
  try {
    return edit();
  } catch (error) {
    throw error instanceof TomlError ? new SettingsError(`${file}: ${error.message}`) : error;
  }
}

// herdr drops a whole config that it cannot read, so the new text is checked by herdr itself
// first, as a file next to the real one, and that same file then takes its place.
function replaceChecked(file, text, env, beforeWrite = () => {}) {
  const tmp = `${file}.ckit-${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const mode = fs.statSync(file, { throwIfNoEntry: false })?.mode;
    fs.writeFileSync(tmp, text, mode === undefined ? undefined : { mode: mode & 0o777 });
    const check = herdr(['config', 'check'], env, { HERDR_CONFIG_PATH: tmp });
    if (!check.ok && !check.missing)
      throw new SettingsError(
        `${file}: herdr does not accept the changed file, so nothing was written\n${check.text.replaceAll(tmp, file)}`,
      );
    beforeWrite();
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    if (error instanceof SettingsError) throw error;
    throw new SettingsError(`${file}: it cannot be written (${error.code ?? error.message})`);
  }
}

const reload = (env) => herdr(['server', 'reload-config'], env).ok;

export function applyProfile({ colors, env = process.env } = {}) {
  const file = configFile(env);
  const earlier = readState().files[file];
  const before = readText(file);
  const mode = colors ?? earlier?.colors ?? 'truecolor';
  const check = herdr(['config', 'check'], env, { HERDR_CONFIG_PATH: file });
  if (check.missing) throw new SettingsError(NO_HERDR);
  if (!check.ok && before !== null)
    throw new SettingsError(
      `${file}: herdr reports problems in this file. Fix them first; nothing was changed\n${check.text}`,
    );
  let text = before ?? '';
  const keys = {};
  const changes = [];
  for (const wanted of profileKeys(mode, text.includes('\r\n') ? '\r\n' : '\n')) {
    const { key, target, raw } = wanted;
    const current = editing(file, () => tomlGet(text, target));
    // A value ckit wrote is not the user's choice: what was there before it stays on record.
    const ours = earlier && current !== null && current === earlier.keys?.[key]?.wrote;
    keys[key] = { wrote: raw, previous: ours ? (earlier.keys[key].previous ?? null) : current };
    if (current !== raw) text = editing(file, () => tomlSet(text, target, raw));
    changes.push({ ...wanted, from: current });
  }
  // The whole earlier file can come back only while nobody else has touched it since.
  const untouched = before !== null && shortHash(before) === earlier?.snapshot?.after;
  const snapshot = !earlier
    ? { before, after: shortHash(text) }
    : untouched
      ? { before: earlier.snapshot.before, after: shortHash(text) }
      : null;
  const record = { at: new Date().toISOString(), colors: mode, rules: rulesHash(), keys, snapshot };
  const save = (value) =>
    saveState((state) => {
      if (value) state.files[file] = value;
      else delete state.files[file];
    });
  const changed = text !== before;
  if (!changed) save(record);
  else {
    let recorded = false;
    try {
      // The record goes first: values in the config without one could not be undone.
      replaceChecked(file, text, env, () => {
        save(record);
        recorded = true;
      });
    } catch (error) {
      if (recorded) forget(() => save(earlier));
      throw error;
    }
  }
  return { file, colors: mode, changes, changed, reloaded: changed && reload(env) };
}

// Cleaning up after a failed write must not hide that failure behind one of its own.
function forget(undo) {
  try {
    undo();
  } catch {
    // the first failure is the one to report
  }
}

// Each recorded key goes back only while it still holds what ckit wrote; a key the user has
// changed since is theirs and stays.
function restore(file, record, env) {
  const current = readText(file);
  const entries = Object.entries(record.keys ?? {});
  let text = current;
  let changes;
  if (current !== null && record.snapshot && shortHash(current) === record.snapshot.after) {
    text = record.snapshot.before;
    changes = entries.map(([key, { wrote, previous }]) => ({ key, wrote, to: previous }));
  } else if (current !== null) {
    changes = entries.map(([key, { wrote, previous }]) => {
      const target = key.split('.');
      const now = editing(file, () => tomlGet(text, target));
      if (now !== wrote) return { key, wrote, kept: now };
      if (previous === null) text = tomlRemove(text, target);
      else if (previous !== wrote) text = tomlSet(text, target, previous);
      return { key, wrote, to: previous };
    });
  } else changes = entries.map(([key, { wrote }]) => ({ key, wrote, kept: null }));
  const changed = text !== current;
  if (changed && text === null) fs.rmSync(file, { force: true });
  else if (changed) replaceChecked(file, text, env);
  saveState((state) => {
    delete state.files[file];
  });
  return { file, changes, changed, reloaded: changed && reload(env) };
}

export function removeProfile({ env = process.env } = {}) {
  return Object.entries(readState().files).map(([file, record]) => restore(file, record, env));
}

export function profileStatus({ env = process.env } = {}) {
  const here = herdrHere(env);
  let state = { files: {} };
  try {
    state = readState();
    if (!here) return { here, decision: state.decision ?? null };
    const version = herdr(['--version'], env).text.split('\n')[0];
    const file = configFile(env);
    const record = state.files[file] ?? null;
    const text = readText(file) ?? '';
    const colors = record?.colors ?? 'truecolor';
    const keys = profileKeys(colors, text.includes('\r\n') ? '\r\n' : '\n').map((wanted) => ({
      ...wanted,
      current: editing(file, () => tomlGet(text, wanted.target)),
    }));
    return {
      here,
      version,
      file,
      record,
      colors,
      keys,
      resumes: editing(file, () => tomlGet(text, RESUMES)) !== 'false',
      decision: state.decision ?? null,
      outdated: Boolean(record) && record.rules !== rulesHash(),
    };
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    return { here, decision: state.decision ?? null, error: error.message };
  }
}

export function describeStatus(status) {
  if (!status.here) return 'none (herdr is not on this machine)';
  if (status.error) return `unreadable (${status.error})`;
  const inPlace = status.keys.filter((key) => key.current === key.raw).length;
  const count = `${inPlace} of ${status.keys.length} keys in place`;
  if (status.record)
    return `applied ${status.record.at.slice(0, 10)} (${status.colors}) · ${count}${status.outdated ? " · ckit's rules changed since" : ''}`;
  const answer = status.decision?.answer;
  if (answer === 'declined' || answer === 'off')
    return `${answer === 'off' ? 'turned off' : 'declined'} ${status.decision.at.slice(0, 10)} · ${count}`;
  return `not applied · ${count}`;
}

// One line for the session start, at most once a week: the offer while nothing was decided, or
// a note when the machine runs on older rules than it could. Null when there is nothing to say.
export function sessionNote(env = process.env, now = Date.now()) {
  if (!herdrHere(env)) return null;
  let state;
  try {
    state = readState();
  } catch {
    return null;
  }
  const answer = state.decision?.answer;
  const outdated =
    answer === 'applied' && Object.values(state.files).some((file) => file.rules !== rulesHash());
  const behind = answer === 'applied' && detectionBehind(state);
  if (answer && !outdated && !behind) return null;
  const last = Date.parse(state.offeredAt ?? '');
  if (Number.isFinite(last) && now - last < OFFER_EVERY_MS) return null;
  try {
    saveState((next) => {
      next.offeredAt = new Date(now).toISOString();
    });
  } catch {
    return null;
  }
  if (outdated) return RULES_CHANGED;
  return behind ? RULES_BEHIND : OFFER;
}
