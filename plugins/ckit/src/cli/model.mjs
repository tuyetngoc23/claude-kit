// ckit model [status] | use <preset> | off  [--config-dir <dir>]...
//   Model presets in a Claude config directory: which model plans, which advises, which implements.
import path from 'node:path';
import { readJsonOrNull } from '../lib/config.mjs';
import {
  applyPreset,
  defaultConfigDir,
  describeStatus,
  KEYS,
  modelCall,
  PRESETS,
  presetStatus,
  recordedFiles,
  removePreset,
  SettingsError,
  settingsFile,
  shown,
} from '../lib/model-presets.mjs';
import { canonical, ROOT } from '../lib/root.mjs';

const NAMES = Object.keys(PRESETS);
const USAGE = `usage: ckit model [status] [--config-dir <dir>]...     presets, what is active, what keeps the advisor off
       ckit model use <${NAMES.join('|')}> [--config-dir <dir>]...
       ckit model off [--config-dir <dir>]...          put back what was there before \`use\`

  --config-dir   a Claude config directory (default: $CLAUDE_CONFIG_DIR, else ~/.claude); repeatable
`;

const say = (text) => process.stdout.write(`${text}\n`);
const fail = (text) => process.stderr.write(`ckit model: ${text}\n`);

export function run(argv) {
  const call = modelCall(argv.map((text) => ({ text })));
  if (call.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const problem = call.unknown
    ? `unknown option "${call.unknown}"`
    : call.dirs.includes('')
      ? '--config-dir needs a directory'
      : null;
  if (problem) {
    fail(problem);
    return 2;
  }
  const dirs = call.dirs.length ? call.dirs : [defaultConfigDir()];
  if (call.action === 'status' && !call.words.length) return status(call.dirs);
  if (call.action === 'use' && call.words.length === 1) return use(call.words[0], dirs);
  if (call.action === 'off' && !call.words.length) return off(dirs);
  process.stderr.write(USAGE);
  return 2;
}

// One directory that cannot be changed does not stop the others; the exit code still says so.
function each(dirs, act) {
  const seen = new Set();
  let failed = false;
  for (const dir of dirs) {
    try {
      const file = settingsFile(dir);
      if (!seen.has(file)) act(dir);
      seen.add(file);
    } catch (error) {
      if (!(error instanceof SettingsError)) throw error;
      fail(error.message);
      failed = true;
    }
  }
  return failed ? 1 : 0;
}

const delta = ({ before, after }) =>
  KEYS.filter((key) => before[key] !== after[key])
    .map((key) => `${key} ${shown(before[key])} → ${shown(after[key])}`)
    .join(', ');

function use(name, dirs) {
  if (!Object.hasOwn(PRESETS, name)) {
    // `opusplan` and `haiku` are what Claude Code calls them, which reads like a preset name.
    const owner = NAMES.find((key) => PRESETS[key].settings.model === name);
    const hint = owner ? ` ("${name}" is the Claude Code model that ${owner} sets)` : '';
    fail(`no preset "${name}"; the presets are ${NAMES.join(' and ')}${hint}`);
    return 2;
  }
  const { roles, settings } = PRESETS[name];
  let written = false;
  const code = each(dirs, (dir) => {
    const result = applyPreset(dir, name);
    written = true;
    say(
      result.changed
        ? `updated ${result.file}: ${delta(result)}`
        : `unchanged ${result.file}: it already has ${name}`,
    );
    notes(presetStatus(dir), { planner: false });
  });
  if (!written) return code;
  say(
    `${name}: ${roles.plan} plans (in plan mode), ${roles.advisor} advises, ${roles.implement} implements. Claude Code shows it as model ${settings.model} with advisor ${settings.advisorModel}.`,
  );
  say(
    `Plan mode is where ${roles.plan} runs: Shift+Tab, or \`claude --permission-mode plan\`. Outside plan mode every turn runs on ${roles.implement}.`,
  );
  say(
    `New sessions start with it. In a session that is already open, type \`/model ${settings.model}\` and \`/advisor ${settings.advisorModel}\`; it may get the advisor at once.`,
  );
  if (settings.advisorModel === 'fable')
    say(
      `Fable as the advisor can bill to usage credits. If Claude Code asks for that consent, give it with \`/model fable\`, then run \`ckit model use ${name}\` again: \`/model fable\` saves fable as the model.`,
    );
  if (settings.model === 'opusplan')
    say(
      `Past 200k tokens in a conversation, plan mode stays on ${roles.implement}: plan early, or \`/clear\` first.`,
    );
  say('`ckit model off` puts the earlier values back.');
  return code;
}

function off(dirs) {
  return each(dirs, (dir) => {
    const result = removePreset(dir);
    if (!result.preset) return say(`unchanged ${result.file}: no preset is active`);
    for (const key of result.kept)
      say(
        `kept ${key} ${shown(result.before[key])} in ${result.file}: it was changed after \`ckit model use\``,
      );
    const lost = result.recorded ? '' : '; ckit has no record of the values before the preset';
    if (result.changed) say(`updated ${result.file}: ${delta(result)}${lost}`);
    else if (!result.kept.length) say(`unchanged ${result.file}: the earlier values were the same`);
  });
}

function status(dirs) {
  say('presets');
  const width = Math.max(...NAMES.map((name) => name.length));
  for (const name of NAMES) {
    const { roles, settings } = PRESETS[name];
    say(
      `  ${name.padEnd(width)}  plan ${roles.plan} · advise ${roles.advisor} · implement ${roles.implement}  (model ${settings.model}, advisorModel ${settings.advisorModel})`,
    );
  }
  const targets = dirs.length
    ? dirs
    : [defaultConfigDir(), ...recordedFiles().map((file) => path.dirname(file))];
  const seen = new Set();
  for (const dir of targets) {
    const state = presetStatus(dir);
    if (seen.has(state.file)) continue;
    seen.add(state.file);
    say(`${state.file}: ${describeStatus(state)}`);
    notes(state);
  }
  projectNotes(seen);
  return 0;
}

// The advisor fails without an error, so what keeps it off is said next to the preset.
function notes(state, { planner = true } = {}) {
  if (state.error) return;
  const roles = PRESETS[state.active]?.roles;
  if (planner && roles)
    say(`  plan mode is where ${roles.plan} runs: Shift+Tab, or \`claude --permission-mode plan\``);
  for (const { name, source } of state.blockers) say(`  advisor off: ${name} is set (${source})`);
  for (const { name, source } of state.overrides)
    say(`  overridden: ${name} is set (${source}) and wins over the preset's model`);
}

// Project settings win over the user's: a preset can look active while another model runs here.
function projectNotes(userFiles) {
  for (const name of ['settings.json', 'settings.local.json']) {
    const file = path.join(ROOT, '.claude', name);
    if (userFiles.has(canonical(file))) continue;
    const data = readJsonOrNull(file);
    const keys = KEYS.filter((key) => typeof data?.[key] === 'string');
    if (keys.length) say(`${file} sets ${keys.join(' and ')}: in this project it wins`);
  }
}
