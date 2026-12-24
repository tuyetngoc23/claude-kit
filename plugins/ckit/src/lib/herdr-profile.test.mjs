// Run: node --test src/lib/herdr-profile.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-herdr-profile-')));
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
const profile = await import('./herdr-profile.mjs');
const { tomlSet } = await import('./toml-edit.mjs');
const { SettingsError } = await import('./claude-settings.mjs');
const { shortHash } = await import('./root.mjs');

const DAY = 24 * 60 * 60 * 1000;
const NOWHERE = { PATH: path.join(base, 'empty') };
const IN_PANE = { ...NOWHERE, HERDR_ENV: '1' };
const words = (text) =>
  text
    .split(' ')
    .filter(Boolean)
    .map((word) => ({ text: word, dynamic: word.startsWith('$') }));
const verdict = (text) => profile.herdrVerdict(profile.herdrCall(words(text)));

after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => fs.rmSync(process.env.CLAUDE_KIT_STATE_DIR, { recursive: true, force: true }));

describe('herdr profile', () => {
  test('a change needs the user, a look does not', () => {
    for (const call of ['apply', 'apply --colors ansi', 'off', 'pane-colors 256'])
      assert.equal(verdict(call).decision, 'ask', call);
    assert.match(verdict('apply').reason, /^herdr profile: this writes ckit's herdr settings/);
    assert.match(verdict('off').reason, /^herdr profile: this puts back/);
    // The prompt names every file the command touches, also the ones for Antigravity.
    for (const named of ['hooks.json', 'agent-detection/agy.toml', 'shell startup file'])
      assert.ok(verdict('apply').reason.includes(named), named);
    for (const named of ['hook block', 'rules file for Antigravity', 'shell startup file'])
      assert.ok(verdict('off').reason.includes(named), named);
    assert.match(
      verdict('pane-colors truecolor').reason,
      /^herdr pane colors: this adds to, or removes/,
    );
    for (const call of ['', 'status', 'decline', 'pane-colors', 'apply --help', 'off -h'])
      assert.equal(verdict(call), null, call);
    for (const call of ['$ACTION', 'apply --colors $MODE', 'pane-colors $MODE']) {
      assert.equal(verdict(call).decision, 'deny', call);
      assert.match(verdict(call).reason, /write the command literally/);
    }
    assert.deepEqual(
      (({ action, colors, words: rest, unknown }) => ({ action, colors, rest, unknown }))(
        profile.herdrCall(words('pane-colors 256 --colors ansi --force')),
      ),
      { action: 'pane-colors', colors: 'ansi', rest: ['256'], unknown: '--force' },
    );
  });

  test('the fallback pattern of a crashed guard finds the changing commands only', () => {
    for (const command of [
      'ckit herdr apply',
      'node /opt/kit/bin/ckit herdr off',
      'ckit herdr pane-colors 256',
      'ckit herdr apply --colors ansi',
    ])
      assert.match(command, profile.HERDR_CHANGE);
    for (const command of ['ckit herdr', 'ckit herdr status', 'ckit herdr decline', 'herdr apply'])
      assert.doesNotMatch(command, profile.HERDR_CHANGE);
  });

  test('the profile is the common keys and one row layout per agent file', () => {
    assert.deepEqual(profile.profileAgents(), ['agy', 'claude']);
    const keys = profile.profileKeys();
    assert.deepEqual(
      keys.map(({ key, raw }) => (raw.includes('\n') ? key : `${key} = ${raw}`)),
      [
        'ui.status_indicators = "symbols"',
        'ui.agent_panel_sort = "priority"',
        'ui.toast.delivery = "system"',
        'theme.name = "catppuccin"',
        'theme.auto_switch = false',
        'ui.sidebar.agents.rows_by_agent.agy',
        'ui.sidebar.agents.rows_by_agent.claude',
      ],
    );
    const claude = keys.at(-1);
    assert.deepEqual(claude.target, ['ui', 'sidebar', 'agents', 'rows_by_agent', 'claude']);
    assert.equal(claude.rows, 3);
    assert.equal(
      claude.raw,
      [
        '[',
        '  ["state_icon", "machine", "workspace", "tab"],',
        '  [{ token = "terminal_title_stripped", rules = [{ equals = "Claude Code", dim = true }] }],',
        '  [{ token = "state_text", rules = [',
        '    { starts_with = "🔐", fg = "#f38ba8", bold = true },',
        '    { starts_with = "📋", fg = "#cba6f7", bold = true },',
        '    { starts_with = "❓", fg = "#fab387", bold = true },',
        '    { starts_with = "💬", fg = "#fab387" },',
        '    { starts_with = "⏳", fg = "#f9e2af" },',
        '    { starts_with = "⏰", fg = "#89dceb" },',
        '  ] }],',
        ']',
      ].join('\n'),
    );
    assert.equal(
      profile.profileKeys('truecolor', '\r\n').at(-1).raw,
      claude.raw.replaceAll('\n', '\r\n'),
    );
    const ansi = Object.fromEntries(profile.profileKeys('ansi').map(({ key, raw }) => [key, raw]));
    assert.equal(ansi['theme.name'], '"terminal"');
    assert.doesNotMatch(Object.values(ansi).join('\n'), /fg = /);
    assert.match(ansi['ui.sidebar.agents.rows_by_agent.agy'], /\n {2}\["agent"\],\n/);
    assert.match(profile.rulesHash(), /^[0-9a-f]{12}$/);
    assert.equal(profile.rulesHash(), profile.rulesHash());
  });

  test('a session is told once a week, until the user has answered', () => {
    const now = Date.parse('2026-01-10T00:00:00Z');
    assert.equal(profile.sessionNote(NOWHERE, now), null);
    assert.equal(fs.existsSync(profile.STATE_FILE), false);
    const offer = profile.sessionNote(IN_PANE, now);
    assert.match(offer, /^herdr profile \(ckit\): this machine runs herdr/);
    assert.match(offer, /run `ckit herdr apply`: the permission prompt is their answer/);
    assert.match(offer, /If they decline, run `ckit herdr decline`/);
    assert.equal(profile.sessionNote(IN_PANE, now + 6 * DAY), null);
    assert.equal(profile.sessionNote(IN_PANE, now + 8 * DAY), offer);
    for (const answer of ['declined', 'off', 'applied']) {
      profile.recordDecision(answer);
      assert.equal(profile.sessionNote(IN_PANE, now + 30 * DAY), null, answer);
      assert.equal(profile.profileApplied(), answer === 'applied');
    }
  });

  test('a machine that applied an older set of rules is told that they changed', () => {
    const now = Date.parse('2026-01-10T00:00:00Z');
    profile.recordDecision('applied');
    profile.saveState((state) => {
      state.files['/somewhere/config.toml'] = { rules: profile.rulesHash(), keys: {} };
    });
    assert.equal(profile.sessionNote(IN_PANE, now), null);
    profile.saveState((state) => {
      state.files['/somewhere/config.toml'].rules = 'an-older-set';
    });
    const note = profile.sessionNote(IN_PANE, now);
    assert.match(note, /^herdr profile \(ckit\): ckit's herdr rules changed since/);
    assert.equal(profile.sessionNote(IN_PANE, now + DAY), null);
    assert.equal(profile.sessionNote(IN_PANE, now + 8 * DAY), note);
  });

  test('a machine whose rules for Antigravity fell behind the ones herdr downloaded is told', () => {
    const now = Date.parse('2026-01-10T00:00:00Z');
    const downloaded = path.join(base, 'agy.toml');
    fs.writeFileSync(downloaded, 'version = "1"\n');
    const from = { file: downloaded, hash: shortHash('version = "1"\n'), version: '1' };
    profile.saveState((state) => {
      state.detection = { file: '/somewhere/agy.toml', hash: 'any', from };
    });
    fs.writeFileSync(downloaded, 'version = "2"\n');
    assert.equal(profile.detectionBehind(profile.readState()), true);
    // Nothing was offered yet, so the offer comes first; `off` and `decline` end every note.
    assert.match(profile.sessionNote(IN_PANE, now), /^herdr profile \(ckit\): this machine runs/);
    for (const answer of ['declined', 'off']) {
      profile.recordDecision(answer);
      assert.equal(profile.sessionNote(IN_PANE, now + 30 * DAY), null, answer);
    }
    profile.recordDecision('applied');
    const note = profile.sessionNote(IN_PANE, now + 30 * DAY);
    assert.match(note, /^herdr profile \(ckit\): herdr has downloaded newer rules for Antigravity/);
    assert.match(note, /`ckit herdr apply` builds it again from the newer rules/);
    assert.equal(profile.sessionNote(IN_PANE, now + 31 * DAY), null);
    assert.equal(profile.sessionNote(IN_PANE, now + 38 * DAY), note);

    fs.writeFileSync(downloaded, 'version = "1"\n');
    assert.equal(profile.sessionNote(IN_PANE, now + 60 * DAY), null);
    fs.rmSync(downloaded);
    assert.equal(profile.detectionBehind(profile.readState()), false);
    assert.equal(profile.detectionBehind({ files: {} }), false);
  });

  test('a record that cannot be read is never replaced, and counts as not applied', () => {
    fs.mkdirSync(path.dirname(profile.STATE_FILE), { recursive: true });
    fs.writeFileSync(profile.STATE_FILE, '{ broken');
    assert.equal(profile.profileApplied(), false);
    assert.equal(profile.sessionNote(IN_PANE), null);
    assert.throws(() => profile.readState(), SettingsError);
    assert.throws(() => profile.recordDecision('applied'), /herdr\.json: it cannot be read/);
    assert.equal(fs.readFileSync(profile.STATE_FILE, 'utf8'), '{ broken');
  });

  // Runs where herdr is installed; elsewhere the stub in src/cli/herdr.test.mjs stands in.
  test('herdr itself accepts the profile, on an empty config and on its default one', (t) => {
    const probe = spawnSync('herdr', ['--default-config'], { encoding: 'utf8' });
    if (probe.error || probe.status !== 0) return t.skip('herdr is not on this machine');
    const dir = fs.mkdtempSync(path.join(base, 'real-'));
    for (const colors of profile.COLORS)
      for (const [name, start] of [
        ['empty', ''],
        ['default', probe.stdout],
      ]) {
        let text = start;
        for (const { target, raw } of profile.profileKeys(colors))
          text = tomlSet(text, target, raw);
        const file = path.join(dir, `${colors}-${name}.toml`);
        fs.writeFileSync(file, text);
        const check = spawnSync('herdr', ['config', 'check'], {
          env: { ...process.env, HERDR_CONFIG_PATH: file },
          encoding: 'utf8',
        });
        assert.equal(check.status, 0, `${colors} on ${name}: ${check.stdout}${check.stderr}`);
      }
  });
});
