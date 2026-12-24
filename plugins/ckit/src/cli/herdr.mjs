// ckit herdr [status] | apply [--colors truecolor|ansi] | off | decline | pane-colors [256|truecolor]
// Applies ckit's herdr profile to this machine, or takes it out again.
import path from 'node:path';
import { SettingsError } from '../lib/claude-settings.mjs';
import {
  agyHere,
  agySignal,
  agyStatus,
  installAgyHooks,
  removeAgyHooks,
  setAgySignal,
  SIGNAL_LINE,
} from '../lib/herdr-agy.mjs';
import { detectionStatus, installDetection, removeDetection } from '../lib/herdr-detection.mjs';
import {
  applyProfile,
  COLORS,
  describeStatus,
  herdr,
  herdrCall,
  profileApplied,
  profileStatus,
  recordDecision,
  removeProfile,
} from '../lib/herdr-profile.mjs';
import { savedResumes } from '../lib/herdr-resume.mjs';
import { tilde } from '../lib/installs.mjs';
import { MODES, paneColors, setPaneColors } from '../lib/pane-colors.mjs';
import { shellName } from '../lib/shell-block.mjs';

const USAGE = `usage: ckit herdr [status] | apply [--colors truecolor|ansi] | off | decline | pane-colors [256|truecolor]

Applies ckit's herdr profile to this machine: common settings (theme, sorting, toasts), sidebar
rows for Claude and Antigravity, labels that say why a pane waits, and session restore: herdr
reopens each Claude session, on its account and at its effort, when it starts again.

  status        what herdr has now, next to the profile (the default)
  apply         write the profile into herdr's config.toml, turn the wait labels and
                session restore on, and set Antigravity up where it is installed: its
                hooks, herdr's rules for its dialogs, its signal that it waits
                --colors ansi   for a terminal without 24-bit color (default: truecolor)
  off           put back what was there before \`apply\`
  decline       do not offer the profile again
  pane-colors   256: programs in herdr panes use 256 colors; truecolor: undo that

Inside a Claude Code session, \`apply\`, \`off\` and \`pane-colors <mode>\` ask you first.
`;

const say = (text) => process.stdout.write(`${text}\n`);
const fail = (text) => process.stderr.write(`ckit herdr: ${text}\n`);
const row = (word, text) => say(`  ${word.padEnd(9)}  ${text}`);
// A row layout is many lines of TOML: the receipt names it instead of printing it.
const long = (raw) => raw.includes('\n');
const brief = (raw) => (long(raw) ? 'a value of several lines' : raw);
const shown = (key, raw, rows) =>
  rows ? `${key} (${rows} rows)` : long(raw) ? key : `${key} = ${raw}`;

function reloadLine({ changed, reloaded }) {
  if (!changed) return;
  say(
    reloaded
      ? 'herdr reloaded its config'
      : 'herdr is not running: it reads the file when it starts',
  );
}

// A file that cannot be read stops its own part only: the herdr settings are still the user's
// answer, and the line says what was left alone.
function part(name, act, describe) {
  try {
    say(`Antigravity ${name}: ${describe(act())}`);
    return true;
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    say(`Antigravity ${name}: not changed (${error.message})`);
    return false;
  }
}

const NEEDS = 'the labels for a permission and a question need Antigravity CLI 1.5.30 or newer';
const withRules = (version) => `herdr's rules ${version ?? 'of unknown version'} with ckit's`;
const reloaded = (done) =>
  done.reloaded ? 'herdr reloaded its rules' : 'herdr is not running: it reads them when it starts';
const signalOn = () => setAgySignal(true);
const signalOff = () => setAgySignal(false);

function applyAntigravity() {
  const hooks = part('hooks', installAgyHooks, (done) => {
    if (done.skipped) return 'skipped, there is no ~/.gemini/config on this machine';
    const verb = !done.changed ? 'unchanged in' : done.had ? 'updated in' : 'added to';
    const found = done.version ? `this one is ${done.version}` : '`agy --version` did not answer';
    return `${verb} ${tilde(done.hooks)}${done.partial ? ` · ${NEEDS}, and ${found}` : ''}`;
  });
  if (!agyHere()) return hooks;
  const rules = part('rules', installDetection, (done) => {
    if (done.kept)
      return `kept ${tilde(done.file)}: ckit did not write it, or it was changed since. Remove it and run \`ckit herdr apply\` again for ckit's rules`;
    if (!done.changed) return `unchanged in ${tilde(done.file)}`;
    return `written to ${tilde(done.file)} (${withRules(done.version)}) · ${reloaded(done)}`;
  });
  const signal = part('signal', signalOn, (done) => {
    if (!done.file)
      return `not set: the shell is ${shellName()}, and ckit edits the startup file of zsh and bash only. Antigravity says that it waits once AGY_CLI_OSC94=on is set in herdr panes; in sh that is: ${SIGNAL_LINE}`;
    if (!done.changed) return `unchanged in ${tilde(done.file)}`;
    const verb = done.had ? 'updated in' : 'added to';
    return `block ${verb} ${tilde(done.file)}; it counts for Antigravity started from a new shell in a herdr pane`;
  });
  return hooks && rules && signal;
}

function removeAntigravity() {
  const hooks = part('hooks', removeAgyHooks, (done) => {
    if (!done.recorded) return 'none on record';
    if (done.kept.length)
      return `kept ${done.kept.map(tilde).join(' and ')}: changed after \`ckit herdr apply\``;
    return `removed from ${tilde(done.hooks)}`;
  });
  const rules = part('rules', removeDetection, (done) => {
    if (!done.recorded) return 'none on record';
    if (done.kept) return `kept ${tilde(done.file)}: changed after \`ckit herdr apply\``;
    return `removed ${tilde(done.file)} · ${reloaded(done)}`;
  });
  const signal = part('signal', signalOff, (done) =>
    done.changed ? `block removed from ${tilde(done.file)}` : 'no block to remove',
  );
  return hooks && rules && signal;
}

function apply(colors) {
  const result = applyProfile({ colors });
  say(`herdr profile (${result.colors}) in ${tilde(result.file)}`);
  for (const { key, raw, rows, from } of result.changes) {
    if (from === raw) row('unchanged', shown(key, raw, rows));
    else if (from === null) row('added', shown(key, raw, rows));
    else if (rows) row('updated', `${shown(key, raw, rows)}; the earlier value is on record`);
    else row('updated', `${key}: ${from} -> ${raw}`);
  }
  reloadLine(result);
  const antigravity = applyAntigravity();
  recordDecision('applied');
  say('wait labels: on for Claude sessions started from now on');
  say('session restore: on for the same sessions; herdr reopens them when it starts again');
  return antigravity ? 0 : 1;
}

function off() {
  const results = removeProfile();
  if (!results.length) say('herdr profile: no herdr config is on record');
  for (const result of results) {
    say(`herdr profile off in ${tilde(result.file)}`);
    for (const change of result.changes) {
      if ('kept' in change) {
        const now = change.kept === null ? 'is gone' : `is now ${brief(change.kept)}`;
        row('kept', `${change.key} ${now}: it was changed after \`ckit herdr apply\``);
      } else if (change.to === null) row('removed', change.key);
      else if (change.to === change.wrote) row('unchanged', shown(change.key, change.to));
      else row('restored', shown(change.key, change.to));
    }
    reloadLine(result);
  }
  const antigravity = removeAntigravity();
  const was = profileApplied();
  recordDecision('off');
  say(`wait labels: ${was ? 'off for Claude sessions started from now on' : 'were off'}`);
  // herdr drops a command only when Claude exits in its pane: nothing ckit can send clears it.
  if (was) say('session restore: off; herdr keeps a command it holds until Claude exits there');
  return antigravity ? 0 : 1;
}

function colorSample() {
  const swatch = (code, name) => `\x1b[${code}m██\x1b[0m ${name}`;
  return `colors here: ${swatch('38;2;243;139;168', '24-bit')}  ${swatch('38;5;211', '256')}  ${swatch('91', '16')}  (a block without color is a depth this terminal lacks)`;
}

function paneLine() {
  const { file, mode } = paneColors();
  const where = file
    ? `${mode === '256' ? 'ckit block in' : 'no ckit block in'} ${tilde(file)}`
    : 'this shell is not zsh or bash';
  return `pane colors: ${mode === '256' ? '256' : '24-bit'} (${where}) · COLORTERM here: ${process.env.COLORTERM || 'unset'}`;
}

function antigravityLines() {
  const agy = agyStatus();
  if (!agy.present) return ['Antigravity hooks: no ~/.gemini/config on this machine'];
  const again = '`ckit herdr apply` brings it up to date';
  let hooks = agy.older ? `an older block is installed: ${again}` : 'not installed';
  if (agy.installed) hooks = `installed · ${tilde(agy.hooks)}${agy.partial ? ` · ${NEEDS}` : ''}`;
  const found = detectionStatus();
  let rules = 'not installed';
  if (found.foreign) rules = `not installed · ${tilde(found.file)} is not ckit's`;
  if (found.installed)
    rules = `installed · ${tilde(found.file)} (${withRules(found.version)})${found.behind ? ` · herdr has newer rules of its own: ${again}` : ''}`;
  const { file, on } = agySignal();
  const where = file
    ? `${on ? 'ckit block in' : 'no ckit block in'} ${tilde(file)}`
    : 'this shell is not zsh or bash';
  return [
    `Antigravity hooks: ${agy.error ?? hooks}`,
    `Antigravity rules: ${rules}`,
    `Antigravity signal: ${on ? 'on' : 'off'} (${where}) · AGY_CLI_OSC94 here: ${process.env.AGY_CLI_OSC94 || 'unset'}`,
  ];
}

// A pane's own session is the one beside its socket; outside a pane it is the default one,
// beside the config. A herdr that is not running cannot say which panes hold Claude.
function restoreLine(profile) {
  const dir = path.dirname(process.env.HERDR_SOCKET_PATH || profile.file);
  const saved = savedResumes(path.join(dir, 'session.json'));
  const panes = saved && `Claude in ${saved.resumed} of ${saved.panes} saved panes`;
  if (!profileApplied())
    return saved?.resumed && profile.resumes
      ? `session restore: off · herdr still reopens ${panes}, until Claude exits there`
      : 'session restore: off';
  if (!profile.resumes)
    return 'session restore: on · herdr has it off: resume_agents_on_restore = false under [session]';
  if (!saved) return `session restore: on · no saved session to read in ${tilde(dir)}`;
  let claude = null;
  try {
    const { agents } = JSON.parse(herdr(['agent', 'list']).text).result;
    claude = agents.filter(({ agent }) => agent === 'claude').length;
  } catch {
    return `session restore: on · herdr reopens ${panes} when it starts`;
  }
  // The file trails herdr by a few seconds, so it can still count a pane that Claude has left.
  const held = Math.min(saved.resumed, claude);
  const late = held < claude ? '; a session reports one at its next prompt or answer' : '';
  return `session restore: on · herdr holds a resume command for ${held} of ${claude} Claude panes${late}`;
}

function status() {
  const profile = profileStatus();
  if (!profile.here) {
    say('herdr: not on this machine');
    return 0;
  }
  if (profile.error) {
    say(`herdr profile: ${describeStatus(profile)}`);
    return 1;
  }
  say(`herdr: ${profile.version} · ${tilde(profile.file)}`);
  say(`profile: ${describeStatus(profile)}`);
  for (const { key, raw, rows, current } of profile.keys) {
    if (current === raw) continue;
    if (current === null) row('missing', shown(key, raw, rows));
    else if (rows) row('differs', `${key} has another layout than the profile`);
    else row('differs', `${key} = ${current} (profile: ${raw})`);
  }
  say(`wait labels: ${profileApplied() ? 'on' : 'off'}`);
  say(restoreLine(profile));
  for (const line of antigravityLines()) say(line);
  say(paneLine());
  if (process.stdout.isTTY) say(colorSample());
  if (!profile.record || profile.outdated)
    say('`ckit herdr apply` writes the profile; it asks first.');
  return 0;
}

function panes(mode) {
  if (!mode) {
    say(paneLine());
    return 0;
  }
  const { file, changed } = setPaneColors(mode);
  const effect =
    mode === '256'
      ? 'programs started in herdr panes use 256 colors; restart the agents that are running'
      : "ckit's block is gone; new shells in herdr panes have 24-bit color again";
  say(
    `${changed ? 'updated' : 'unchanged'} ${tilde(file)}: ${changed ? effect : `pane colors were ${mode} already`}`,
  );
  return 0;
}

export function run(argv) {
  const call = herdrCall(argv.map((text) => ({ text })));
  if (call.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const { action, words, colors } = call;
  const usage = (text) => {
    fail(text);
    process.stderr.write(USAGE);
    return 2;
  };
  if (call.unknown) return usage(`unknown option ${call.unknown}`);
  if (colors !== null && (action !== 'apply' || !COLORS.includes(colors)))
    return usage(
      action === 'apply' ? `--colors takes ${COLORS.join(' or ')}` : '--colors belongs to `apply`',
    );
  const takes = action === 'pane-colors' ? 1 : 0;
  if (words.length > takes) return usage(`unexpected argument "${words[takes]}"`);
  try {
    if (action === 'status') return status();
    if (action === 'apply') return apply(colors ?? undefined);
    if (action === 'off') return off();
    if (action === 'decline') {
      recordDecision('declined');
      say(
        'herdr profile: declined; ckit will not offer it again. `ckit herdr apply` applies it whenever you want.',
      );
      return 0;
    }
    if (action === 'pane-colors') {
      if (words[0] && !MODES.includes(words[0]))
        return usage(`pane-colors takes ${MODES.join(' or ')}`);
      return panes(words[0]);
    }
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    fail(error.message);
    return 1;
  }
  return usage(`unknown action "${action}"`);
}
