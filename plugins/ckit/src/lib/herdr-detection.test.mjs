// Run: node --test src/lib/herdr-detection.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-herdr-detection-')));
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
const detection = await import('./herdr-detection.mjs');
const { readState } = await import('./herdr-profile.mjs');

// The real herdr, with a config folder of its own and a socket that leads nowhere: it reads
// the rules it downloaded on this machine and never reaches the server that runs here.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^HERDR_/.test(name)),
);
Object.assign(env, {
  XDG_CONFIG_HOME: path.join(base, 'config'),
  HERDR_SOCKET_PATH: path.join(base, 'no.sock'),
});
const installed = path.join(base, 'config', 'herdr', 'agent-detection', 'agy.toml');

const RULE = '─'.repeat(50);
const WAITS = 'Gemini Hydrogen · low · ⚑ 1 needs you · alt+[ agents';
const footer = (left, right = 'Gemini Hydrogen · low') => `${left}${' '.repeat(64)}${right}`;
const PROMPT = [RULE, '>', RULE];

// Screens of Antigravity CLI 1.6.3 as `herdr pane read` gave them, with other paths and names.
// The last three are from reports about herdr: a pane too low, a subagent, a status line below.
const SCREENS = {
  'a file outside the workspace': [
    '● Edited 1 file (notes.md)',
    '● Explored 1 file (hostname) (ctrl+o to expand)',
    '',
    'File access',
    RULE,
    '',
    'Read: /etc/hostname',
    'Reason: outside workspace',
    '',
    'Allow access to this file?',
    '> 1. Yes, allow access',
    '  2. Yes, and always allow non-workspace access',
    '  3. No, deny access',
    '',
    '  ↑/↓ Navigate · ctrl+r Review',
    footer('esc to cancel', `plan · ${WAITS}`),
  ],
  'an edit': [
    '● Edited 1 file (outside.txt)',
    '○ Editing 1 file (new.txt) (ctrl+o to expand)',
    '',
    'Pending edit',
    RULE,
    '',
    '/srv/notes/outside.txt  +1 -1',
    '  1  -  canary2',
    '  1  +  canary3',
    '',
    '  shift+tab to auto-approve file edits',
    'Accept this file edit?',
    '> 1. Yes, accept this change',
    '  2. No, reject this change',
    '',
    '  ↑/↓ Navigate · f full diff · ctrl+r Review',
    footer('esc to cancel', WAITS),
  ],
  'a new file': [
    '● Edited 2 files (outside.txt, new.txt) (ctrl+o to expand)',
    '',
    'Create file',
    RULE,
    '',
    '/srv/notes/new.txt  +1',
    '  1  +  hi',
    '',
    'Allow creation of this file?',
    '> 1. Yes, allow creation',
    '  2. Yes, and always allow non-workspace access',
    '  3. No, deny creation',
    '',
    '  ↑/↓ Navigate · f full diff · ctrl+r Review',
    footer('esc to cancel', WAITS),
  ],
  'a command': [
    '● Explored 1 file (outside.txt) (ctrl+o to expand)',
    '',
    'Command',
    RULE,
    '',
    'Requesting permission for:',
    '   date -u',
    '',
    'Run this command?',
    '> 1. Yes, run command',
    "  2. Yes, and always allow in this conversation for commands that start with 'date'",
    "  3. Yes, and always allow for commands that start with 'date' (Persist to settings.json)",
    '  4. No, cancel',
    '',
    '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command',
    footer('esc to cancel', `plan · ${WAITS}`),
  ],
  'a question': [
    '? Which title would you like for notes.md?',
    '',
    'Question',
    RULE,
    '',
    'Question 1/1: Which title would you like for notes.md?',
    '',
    '> 1. Alpha',
    '  2. Beta',
    '  3. Write-in...',
    '',
    '  ↑/↓ Navigate · enter Select · esc Skip',
    footer('esc to cancel', `plan · ${WAITS}`),
  ],
  'a turn at work': [
    RULE,
    '> Read the file /etc/hostname and tell me what it says.',
    '⣻ Generating...',
    ...PROMPT,
    footer('esc to cancel', 'plan · Gemini Hydrogen · low'),
  ],
  'a turn that is over': [
    '● Edited 2 files (outside.txt, new.txt) (ctrl+o to expand)',
    '',
    '  Replaced canary2 with canary3 in /srv/notes/outside.txt and created /srv/notes/new.txt.',
    '',
    ...PROMPT,
    footer('? for shortcuts'),
  ],
  'a plan that waits for its review': [
    '● Edited 1 file (implementation_plan.md) (ctrl+o to expand)',
    '',
    '  I have created the implementation plan in',
    '  ~/.gemini/antigravity-cli/brain/1f0e/implementation_plan.md.',
    '',
    '  Please review it (you can also use /artifact) and reply to approve or request changes.',
    `${' '.repeat(60)}1 artifact · /artifact to review`,
    ...PROMPT,
    footer('? for shortcuts', 'plan · Gemini Hydrogen · low'),
  ],
  'an answer that quotes a dialog': [
    '  The dialog says:',
    '  Accept this file edit?',
    '  > 1. Yes, accept this change',
    '    2. No, reject this change',
    '    ↑/↓ Navigate · f full diff',
    '',
    ...PROMPT,
    footer('? for shortcuts'),
  ],
  'the menu of commands': [
    '> /co',
    RULE,
    '> 1. /compact  Compact',
    '  2. /context  Context',
    '  ↑/↓ Navigate · enter Select · tab Complete',
    footer('? for shortcuts'),
  ],
  'an edit in a pane too low for the hint row': [
    '~/project/docs/notes.md  +4 -1',
    '  1  -  Old line of text',
    '  1  +  New line of text',
    '  … 3 more lines (f for full diff)',
    'Reason: outside workspace',
    'Accept this file edit?',
    '> 1. Yes, accept this change',
    '  2. Yes, and always allow non-workspace access',
    '  3. No, reject this change',
  ],
  'a subagent that asks': [
    '  Subagent started.',
    '',
    ' ┃ self needs approval for Bash',
    ` ┃ ${'─'.repeat(45)}`,
    ' ┃',
    ' ┃ ● Bash(sleep 1)',
    ' ┃',
    ' ┃ ctrl+k approve · alt+j manage',
    ...PROMPT,
    '  ● Agent(self: sleeper)  Blocked · Sleep command execution · 5s',
    RULE,
    footer('? for shortcuts'),
  ],
  'a dialog above a status line': [
    'Allow access to this file?',
    '',
    '> 1. Yes, allow access',
    '  3. No, deny access',
    '',
    '  ↑/↓ Navigate · ctrl+r Review',
    footer('  esc to cancel'),
    '« [personal] ~ | Gemini 4 Hydrogen (XHigh) | ctx 13% | ...',
  ],
};
// What herdr has to say about each, and the rule of ckit's that says it; null is a rule of
// herdr's own, or none at all.
const EXPECTED = {
  'a file outside the workspace': ['blocked', 'ckit_dialog_footer'],
  'an edit': ['blocked', 'ckit_dialog_footer'],
  'a new file': ['blocked', 'ckit_dialog_footer'],
  'a command': ['blocked', null],
  'a question': ['blocked', null],
  'a turn at work': ['working', null],
  'a turn that is over': ['idle', null],
  'a plan that waits for its review': ['idle', null],
  'an answer that quotes a dialog': ['idle', null],
  'the menu of commands': ['idle', null],
  'an edit in a pane too low for the hint row': ['blocked', 'ckit_dialog_question'],
  'a subagent that asks': ['blocked', 'ckit_subagent_approval'],
  'a dialog above a status line': ['blocked', 'ckit_dialog_footer'],
};

function explain(lines) {
  const file = path.join(base, 'screen.txt');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const run = spawnSync('herdr', ['agent', 'explain', '--file', file, '--agent', 'agy', '--json'], {
    env,
    encoding: 'utf8',
  });
  return run.error || run.status !== 0 ? null : JSON.parse(run.stdout);
}

after(() => fs.rmSync(base, { recursive: true, force: true }));

describe("herdr's rules for Antigravity", () => {
  test('the rules file goes into the config folder that herdr reads', () => {
    const file = path.join('herdr', 'agent-detection', 'agy.toml');
    assert.equal(detection.detectionFile({}, '/srv/u'), path.join('/srv/u/.config', file));
    const moved = { XDG_CONFIG_HOME: '/elsewhere/config' };
    assert.equal(detection.detectionFile(moved, '/srv/u'), path.join('/elsewhere/config', file));
    assert.equal(
      detection.detectionFile({ XDG_CONFIG_HOME: '' }, '/srv/u'),
      path.join('/srv/u/.config', file),
    );
  });

  // Runs where herdr has downloaded its rules; elsewhere the stub in src/cli/herdr.test.mjs
  // stands in for the steps, and nothing stands in for the reading of a screen.
  test('herdr itself takes the file and reads every dialog as one that waits', (t) => {
    const own = explain([]);
    if (!own) return t.skip('herdr is not on this machine');
    if (!own.manifest_source.startsWith('remote:'))
      return t.skip('herdr has downloaded no rules for Antigravity here');

    const done = detection.installDetection({ env });
    assert.deepEqual(
      { file: done.file, changed: done.changed, version: done.version, reloaded: done.reloaded },
      { file: installed, changed: true, version: own.manifest_version, reloaded: false },
    );
    assert.equal(readState().detection.from.file, own.manifest_source.slice('remote:'.length));
    assert.equal(detection.installDetection({ env }).changed, false);
    assert.deepEqual(detection.detectionStatus({ env }), {
      file: installed,
      installed: true,
      version: own.manifest_version,
      behind: false,
    });

    for (const [name, lines] of Object.entries(SCREENS)) {
      const seen = explain(lines);
      assert.equal(seen.manifest_source, installed, name);
      assert.equal(seen.warning, null, name);
      const [state, rule] = EXPECTED[name];
      assert.equal(seen.state, state, name);
      const matched = seen.matched_rule?.id ?? null;
      if (rule) assert.equal(matched, rule, name);
      else assert.doesNotMatch(matched ?? '', /^ckit_/, name);
    }

    assert.deepEqual(detection.removeDetection({ env }), {
      recorded: true,
      file: installed,
      kept: false,
      reloaded: false,
    });
    assert.equal(fs.existsSync(path.dirname(installed)), false);
    assert.equal(explain([]).manifest_source, own.manifest_source);
  });
});
