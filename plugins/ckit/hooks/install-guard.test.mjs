// Run: node --test hooks/install-guard.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'install-guard-')));
const repo = path.join(base, 'repo');
fs.mkdirSync(repo);
process.env.CLAUDE_KIT_ROOT = repo;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
process.env.CLAUDE_KIT_INSTALL_POLICY = '';
const ledger = await import('../src/lib/installs.mjs');
const hook = fileURLToPath(new URL('./install-guard.mjs', import.meta.url));
const MINE = 'session-mine-0001';
const OTHER = 'session-other-0002';

after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => fs.rmSync(ledger.INSTALLS_DIR, { recursive: true, force: true }));

const run = (payload, vars = {}, raw) =>
  spawnSync(process.execPath, [hook], {
    input: raw ?? JSON.stringify({ session_id: MINE, cwd: repo, ...payload }),
    env: { ...process.env, ...vars },
    encoding: 'utf8',
  });
const json = (payload, vars) => JSON.parse(run(payload, vars).stdout);
const ended = (session) => path.join(ledger.INSTALLS_DIR, 'ended', session);

const tool = (name, session, fields = {}) =>
  ledger.saveEntry({
    id: ledger.newId(),
    kind: 'tool',
    manager: 'npm',
    dir: ledger.TOOLBOX,
    names: [name],
    specs: [name],
    added: [`node_modules/${name}`],
    versions: { [name]: '1.0.0' },
    bytes: 12 * 1024,
    session,
    at: new Date().toISOString(),
    kept: false,
    ...fields,
  });

const packageOf = (name, session) =>
  ledger.saveEntry({
    id: ledger.newId(),
    kind: 'project',
    manager: 'npm',
    dir: repo,
    root: repo,
    label: 'repo',
    names: [name],
    specs: [name],
    added: [`node_modules/${name}`],
    bytes: 3 * 1024 * 1024,
    session,
    at: new Date().toISOString(),
    kept: false,
  });

describe('SessionStart', () => {
  test('states the rule and nothing else on a clean machine', () => {
    const result = run({ hook_event_name: 'SessionStart' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Install policy \(ckit\):/);
    assert.match(result.stdout, /ckit installs add <pkg> --why/);
    assert.doesNotMatch(result.stdout, /install-guard:/);
  });

  test('lists what this session still has and what ended sessions left behind', () => {
    tool('mine-tool', MINE);
    packageOf('orphan-pkg', OTHER);
    tool('running-tool', 'session-third-0003');
    tool('kept-tool', OTHER, { kept: true });
    ledger.markEnded(OTHER);
    const { stdout } = run({ hook_event_name: 'SessionStart' });
    assert.match(
      stdout,
      /install-guard: still installed for this session: mine-tool \(tool, 12K\)\. Remove with `ckit installs remove`/,
    );
    assert.match(
      stdout,
      /install-guard: earlier sessions left temporary installs behind: orphan-pkg \(repo, 3\.0M\)\. Tell the user, then remove them with `ckit installs remove --orphans`/,
    );
    assert.doesNotMatch(stdout, /running-tool|kept-tool/);
  });

  test('a session that starts again is no longer counted as ended', () => {
    ledger.markEnded(MINE);
    run({ hook_event_name: 'SessionStart' });
    assert.equal(fs.existsSync(ended(MINE)), false);
  });

  test('an install nobody claims after a long time is a leftover too', () => {
    tool('old-tool', 'session-third-0003', {
      at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    });
    assert.match(
      run({ hook_event_name: 'SessionStart' }).stdout,
      /left temporary installs behind: old-tool/,
    );
  });
});

describe('SubagentStart', () => {
  test('hands the rule to the subagent as context', () => {
    const { hookSpecificOutput } = json({
      hook_event_name: 'SubagentStart',
      agent_type: 'Explore',
    });
    assert.equal(hookSpecificOutput.hookEventName, 'SubagentStart');
    assert.match(hookSpecificOutput.additionalContext, /^Install policy \(ckit\):/);
  });
});

describe('Stop', () => {
  test('sends Claude back once to remove what it installed for the task', () => {
    tool('mine-tool', MINE, { at: new Date(Date.now() - 60_000).toISOString() });
    packageOf('mine-pkg', MINE);
    const first = json({ hook_event_name: 'Stop', stop_hook_active: false });
    assert.equal(first.decision, 'block');
    assert.match(first.reason, /still installed for this task: /);
    assert.match(first.reason, /mine-tool \(tool, 12K\); mine-pkg \(repo, 3\.0M\)/);
    assert.match(first.reason, /Run `ckit installs remove` now/);
    assert.match(first.reason, /ckit installs keep <name> --why/);
  });

  test('tells the user when Claude stops a second time without cleaning up', () => {
    tool('mine-tool', MINE);
    const second = json({ hook_event_name: 'Stop', stop_hook_active: true });
    assert.equal(second.decision, undefined);
    assert.match(
      second.systemMessage,
      /Claude stopped without removing what it installed temporarily: mine-tool \(tool, 12K\)/,
    );
    assert.match(second.systemMessage, /! ckit installs remove/);
  });

  test('other sessions and kept installs do not hold this session back', () => {
    tool('their-tool', OTHER);
    tool('kept-tool', MINE, { kept: true });
    assert.equal(run({ hook_event_name: 'Stop' }).stdout, '');
  });

  test('a clean stop reports once what was removed and what was kept', () => {
    ledger.recordEvent(MINE, { type: 'add', names: ['jsdom'], bytes: 2048 });
    ledger.recordEvent(MINE, { type: 'remove', names: ['jsdom'], bytes: 2048 });
    ledger.recordEvent(MINE, { type: 'remove', names: ['left-pad'], bytes: 1024 });
    ledger.recordEvent(MINE, { type: 'keep', names: ['prettier'] });
    assert.deepEqual(json({ hook_event_name: 'Stop' }), {
      systemMessage:
        'install-guard: removed the temporary install of jsdom, left-pad (3K); kept prettier with your approval.',
    });
    assert.equal(run({ hook_event_name: 'Stop' }).stdout, '');
  });

  test('a stop with nothing installed stays silent', () => {
    const result = run({ hook_event_name: 'Stop' });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
  });
});

describe('SessionEnd', () => {
  test('marks the session so the next one is told about its leftovers', () => {
    tool('mine-tool', MINE);
    assert.equal(run({ hook_event_name: 'SessionEnd', reason: 'exit' }).stdout, '');
    assert.equal(fs.existsSync(ended(MINE)), true);
    assert.match(
      run({ hook_event_name: 'SessionStart', session_id: OTHER }).stdout,
      /earlier sessions left temporary installs behind: mine-tool/,
    );
  });

  test('a session id that is not one never becomes a file name', () => {
    run({ hook_event_name: 'SessionEnd', session_id: '../../escape' });
    assert.equal(fs.existsSync(path.join(ledger.INSTALLS_DIR, 'ended')), false);
    assert.equal(fs.existsSync(path.join(base, 'escape')), false);
  });
});

describe('switched off and broken input', () => {
  test('policy.installs allow silences every event', () => {
    tool('mine-tool', MINE);
    const vars = { CLAUDE_KIT_INSTALL_POLICY: 'allow' };
    for (const event of ['SessionStart', 'SubagentStart', 'Stop', 'SessionEnd'])
      assert.equal(run({ hook_event_name: event }, vars).stdout, '', event);
    assert.equal(fs.existsSync(ended(MINE)), false);
  });

  test('input that is not JSON and ledger files that are not entries are ignored', () => {
    const garbage = run(null, {}, 'not json');
    assert.equal(garbage.status, 0);
    assert.equal(garbage.stdout, '');
    fs.mkdirSync(path.join(ledger.INSTALLS_DIR, 'entries'), { recursive: true });
    fs.writeFileSync(path.join(ledger.INSTALLS_DIR, 'entries', 'broken.json'), '{ nope');
    fs.writeFileSync(
      path.join(ledger.INSTALLS_DIR, 'entries', 'forged.json'),
      JSON.stringify({ id: 'forged', names: ['x; rm -rf ~'], session: MINE }),
    );
    const stop = run({ hook_event_name: 'Stop' });
    assert.equal(stop.status, 0);
    assert.equal(stop.stdout, '');
  });
});
