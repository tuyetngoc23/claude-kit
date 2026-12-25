// herdr tells from the screen whether Antigravity works, waits or is done, by rules it downloads.
// That set misses most dialogs, so ckit installs a copy of it with its own rules at the end.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SettingsError } from './claude-settings.mjs';
import { write } from './herdr-agy.mjs';
import {
  detectionBehind,
  herdr,
  readState,
  readText,
  RULES_DIR,
  saveState,
} from './herdr-profile.mjs';
import { shortHash } from './root.mjs';

const AGENT = 'agy';
const HEAD = `# Written by \`ckit herdr apply\`: herdr's own rules for Antigravity, then ckit's at the end.
# \`ckit herdr off\` removes this file while nobody has changed it.
`;
const NOT_DOWNLOADED =
  'herdr has not downloaded its rules for Antigravity, and ckit cannot read the ones built into herdr. Run `herdr server update-agent-manifests`, then `ckit herdr apply` again';

// herdr reads an override from its config folder, which is not always where config.toml is.
export const detectionFile = (env = process.env, home = os.homedir()) =>
  path.join(
    env.XDG_CONFIG_HOME || path.join(home, '.config'),
    'herdr',
    'agent-detection',
    `${AGENT}.toml`,
  );

// herdr explains how it reads a screen, and with that which rules file it took for the agent.
function explain(env, screen, extra) {
  const run = herdr(['agent', 'explain', '--file', screen, '--agent', AGENT, '--json'], env, extra);
  let answer = null;
  try {
    answer = JSON.parse(run.out);
  } catch {
    // reported below, with what herdr printed instead
  }
  if (!run.ok || typeof answer?.manifest_source !== 'string')
    throw new SettingsError(
      `herdr does not say which rules it reads for Antigravity (\`herdr agent explain --file\`: ${run.text.split('\n')[0] || 'no answer'})`,
    );
  return answer;
}

// The copy is tried in a config folder of its own first: herdr drops an override it cannot
// read without a word, and the screen would then be read by the downloaded rules alone.
function build(env, tmp, screen) {
  const source = explain(env, screen, { XDG_CONFIG_HOME: path.join(tmp, 'none') }).manifest_source;
  if (source === 'bundled') throw new SettingsError(NOT_DOWNLOADED);
  if (!source.startsWith('remote:'))
    throw new SettingsError(`herdr reads its rules for Antigravity from ${source}`);
  const from = source.slice('remote:'.length);
  const upstream = readText(from);
  if (upstream === null) throw new SettingsError(`${from}: herdr names this file, and it is gone`);
  const own = fs.readFileSync(path.join(RULES_DIR, 'agy-detection.toml'), 'utf8');
  const text = `${HEAD}\n${upstream.trimEnd()}\n\n${own}`;
  const trial = path.join(tmp, 'herdr', 'agent-detection', `${AGENT}.toml`);
  fs.mkdirSync(path.dirname(trial), { recursive: true });
  fs.writeFileSync(trial, text);
  const check = explain(env, screen, { XDG_CONFIG_HOME: tmp });
  if (check.manifest_source !== trial || check.warning)
    throw new SettingsError(
      `herdr does not accept ckit's rules for Antigravity, so nothing was written (${check.warning ?? `it read ${check.manifest_source}`})`,
    );
  const version = check.manifest_version ?? null;
  return { text, from: { file: from, hash: shortHash(upstream), version } };
}

const reload = (env) => herdr(['server', 'reload-agent-manifests'], env).ok;

const record = (value) =>
  saveState((state) => {
    if (value) state.detection = value;
    else delete state.detection;
  });

const ours = (file, text, noted) =>
  text !== null && noted?.file === file && shortHash(text) === noted.hash;

// Cleaning up after a failure must not hide that failure behind one of its own.
function undo(step) {
  try {
    step();
  } catch {
    // the first failure is the one to report
  }
}

export function installDetection({ env = process.env, home } = {}) {
  const file = detectionFile(env, home);
  const earlier = readState().detection ?? null;
  const current = readText(file);
  // An override that ckit did not write, or that was changed since, is the user's own.
  if (current !== null && !ours(file, current, earlier)) return { file, kept: true };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-herdr-rules-'));
  try {
    const screen = path.join(tmp, 'screen.txt');
    fs.writeFileSync(screen, '');
    const { text, from } = build(env, tmp, screen);
    const changed = text !== current;
    // The record goes first: a rules file without one could not be told from the user's.
    record({ file, hash: shortHash(text), from });
    if (!changed) return { file, changed, version: from.version };
    try {
      write(file, text, 0o644);
      const read = explain(env, screen).manifest_source;
      if (read !== file)
        throw new SettingsError(
          `herdr does not read ${file} (it reads ${read}), so that file was taken out again`,
        );
    } catch (error) {
      undo(() => (current === null ? fs.rmSync(file, { force: true }) : write(file, current)));
      undo(() => record(earlier));
      throw error;
    }
    return { file, changed, version: from.version, reloaded: reload(env) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function removeDetection({ env = process.env } = {}) {
  const noted = readState().detection;
  if (!noted) return { recorded: false };
  const { file } = noted;
  const current = readText(file);
  const kept = current !== null && !ours(file, current, noted);
  const removed = current !== null && !kept;
  if (removed) {
    try {
      fs.rmSync(file);
    } catch (error) {
      throw new SettingsError(`${file}: it cannot be removed (${error.code ?? error.message})`);
    }
    // The folder goes with its last file; one that holds other overrides stays.
    undo(() => fs.rmdirSync(path.dirname(file)));
  }
  record(null);
  return { recorded: true, file, kept, reloaded: removed && reload(env) };
}

export function detectionStatus({ env = process.env, home } = {}) {
  const file = detectionFile(env, home);
  const state = readState();
  const current = readText(file);
  if (current === null) return { file, installed: false };
  if (!ours(file, current, state.detection)) return { file, installed: false, foreign: true };
  const { version } = state.detection.from;
  return { file, installed: true, version, behind: detectionBehind(state) };
}
