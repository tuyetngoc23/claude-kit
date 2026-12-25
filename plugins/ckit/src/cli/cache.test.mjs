// Run: node --test src/cli/cache.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { age, cleanUp, ENV, file, home, insideMachine } from '../lib/cache-fixture.mjs';

const { askText, ASKED_DIR, CACHE_DIR, noteAsked, planFile, PLANS_DIR, readPlan } =
  await import('../lib/cache-call.mjs');
const { claudePaths } = await import('../lib/cache-claude.mjs');

const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
// The command finds the config directories of running sessions through /proc. Without it, the
// machine in the temp folder is all it sees, whatever runs on the machine of the test.
const env = { ...process.env, CLAUDE_KIT_NO_PROCFS: '1' };
const ckit = (args, extra = {}) => {
  const run = spawnSync(process.execPath, [bin, 'cache', ...args], {
    env: { ...env, ...extra },
    encoding: 'utf8',
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
};

const logs = claudePaths({ env, home }).logs;
const logFile = (name) => path.join(logs, '-srv-project', 'mcp-logs-server', name);
const OLD = logFile('2026-09-01T10-20-30-456Z.jsonl');
const YOUNG = logFile('2026-11-30T10-20-30-456Z.jsonl');
const TALK = path.join(home, '.claude', 'projects', '-srv-project', 'talk.jsonl');
const SANDBOX = { IS_SANDBOX: '1' };
const PLAN_LINE = /^ {2}ckit cache clean --plan ([a-z0-9]+-[a-f0-9]{6})$/m;

function machine() {
  age(file(OLD, 'y'.repeat(900)), 60);
  age(file(YOUNG, 'y'.repeat(900)), 2);
  file(TALK, '{}\n');
}
const stateFiles = () =>
  fs.existsSync(ENV.CLAUDE_KIT_STATE_DIR)
    ? fs.readdirSync(ENV.CLAUDE_KIT_STATE_DIR, { recursive: true })
    : [];

// A dry run and the id of its list. Nothing may be removed by a list that names a path outside
// the machine in the temp folder.
function listed(...args) {
  const run = ckit(['clean', ...args]);
  const id = PLAN_LINE.exec(run.out)?.[1];
  assert.ok(id, `no list was written:\n${run.out}${run.err}`);
  const { items } = JSON.parse(fs.readFileSync(planFile(id), 'utf8'));
  assert.equal(insideMachine(items.map((item) => item.path)), true);
  return { id, items, out: run.out };
}

after(cleanUp);
beforeEach(() => {
  for (const target of [home, ENV.CLAUDE_KIT_STATE_DIR])
    fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(home);
});

// A machine on which ckit only reports (root, a container) cannot run the tests that remove.
const here = JSON.parse(ckit(['--json']).out).refused;
const skip = here ? `ckit only reports on this machine: ${here}` : false;

describe('ckit cache', () => {
  test('--help prints the usage and looks at nothing', () => {
    machine();
    const help = ckit(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: ckit cache \[status\] \[--all\] \[--json\]\n/);
    assert.match(help.out, /^Groups: claude-versions, claude-plugins, claude-logs, /m);
    const removal = ckit(['clean', '--plan', 'abc123-0a1b2c', '--yes', '--help']);
    assert.deepEqual([removal.code, removal.err], [0, '']);
    assert.match(removal.out, /^usage: /);
    assert.deepEqual(stateFiles(), []);
  });

  test('a call it cannot understand ends with 2 and the usage, and does nothing', () => {
    machine();
    const WRONG = [
      [['bogus'], /^ckit cache: unknown action "bogus"\nusage: /],
      [['--force'], /unknown option --force/],
      [['clean', 'now'], /unexpected word "now"/],
      [['clean', '--older'], /--older needs a value/],
      [['clean', '--older', '0'], /--older takes a whole number of days, 1 or more/],
      [['clean', '--older=1.5'], /--older takes a whole number of days/],
      [['clean', '--only', 'transcripts'], /--only takes names from: claude-versions, /],
      [['clean', '--plan', '../../etc'], /--plan takes the id that `ckit cache clean` printed/],
      [['status', '--list'], /--list belongs to `ckit cache clean`/],
      [['--plan', 'abc123-0a1b2c'], /--plan belongs to `ckit cache clean`/],
      [['clean', '--json'], /--json does not go with a dry run/],
      [['clean', '--yes'], /--yes does not go with a dry run/],
      [['clean', '--plan', 'abc123-0a1b2c', '--older', '3'], /--older does not go with --plan/],
    ];
    for (const [args, message] of WRONG) {
      const run = ckit(args);
      assert.deepEqual([run.code, run.out], [2, ''], args.join(' '));
      assert.match(run.err, message);
      assert.match(run.err, /\nusage: ckit cache /);
    }
    assert.deepEqual(stateFiles(), []);
    assert.equal(fs.existsSync(OLD), true);
  });

  test('the report names what the machine holds and changes nothing', () => {
    machine();
    const read = fs.statSync(OLD).atimeMs;
    const report = ckit([]);
    assert.deepEqual([report.code, report.err], [0, '']);
    assert.match(
      report.out,
      /^Claude Code\n {2}~\/\.claude\s+\S+ {2}idle since \d{4}-\d\d-\d\d · /m,
    );
    assert.match(report.out, /^ {2}MCP logs\s+\S+ {2}2 files · /m);
    assert.match(report.out, /^Conversations are your data: .* ckit never removes them\.$/m);
    assert.match(report.out, /^`ckit cache --all` also measures the package caches/m);
    // The free space of the disk moves between two runs with whatever else writes to it.
    const steady = (out) => out.replace(/^Disk of the home directory: [^\n]*\n/, '');
    assert.equal(steady(ckit(['status']).out), steady(report.out));
    assert.doesNotMatch(ckit(['--all']).out, /`ckit cache --all`/);
    const data = JSON.parse(ckit(['status', '--json']).out);
    assert.deepEqual(
      data.configs.map((config) => config.dir),
      [path.join(home, '.claude')],
    );
    const found = data.groups.find((group) => group.category === 'claude-logs');
    assert.deepEqual([found.title, found.items, found.bytes > 0], ['MCP logs', 2, true]);
    assert.deepEqual(
      data.groups.map((group) => group.category),
      ['claude-versions', 'claude-plugins', 'claude-logs', 'chrome-headless', 'npx'],
    );
    assert.equal(data.packages, null);
    assert.equal(fs.statSync(OLD).atimeMs, read, 'measuring must not count as reading');
    assert.deepEqual(stateFiles(), []);
  });

  test('the report says what can go', { skip }, () => {
    machine();
    const report = ckit([]);
    assert.match(report.out, /^ {2}MCP logs\s+\S+ {2}2 files · 1 used recently · can go: 1 \(/m);
    assert.match(
      report.out,
      /^Can go now: 1 item, \S+\. `ckit cache clean` lists them with the reason for each and removes nothing\.$/m,
    );
    const data = JSON.parse(ckit(['--json']).out);
    assert.equal(data.refused, null);
    assert.deepEqual([data.canGo.items, data.canGo.parts.length], [1, 1]);
    const found = data.groups.find((group) => group.category === 'claude-logs');
    assert.deepEqual([found.canGo.items, found.stays.recent, found.blocked], [1, 1, null]);
    fs.rmSync(OLD);
    assert.match(ckit([]).out, /^Nothing can go now\.$/m);
  });

  test('where ckit only reports, it says why and removes nothing', () => {
    machine();
    const report = ckit([], SANDBOX);
    assert.equal(report.code, 0);
    assert.match(report.out, /^ckit only reports here: this command runs in a sandbox\.$/m);
    assert.match(report.out, /MCP logs\s+\S+ {2}2 files · not cleaned here: this command runs in/);
    assert.doesNotMatch(report.out, /Can go now/);
    assert.equal(JSON.parse(ckit(['--json'], SANDBOX).out).canGo.items, 0);
    const dry = ckit(['clean'], SANDBOX);
    assert.deepEqual([dry.code, dry.out], [1, '']);
    assert.match(dry.err, /^ckit cache: ckit only reports here: this command runs in a sandbox\./);
    assert.deepEqual(stateFiles(), []);
  });
});

describe('ckit cache clean', { skip }, () => {
  test('a dry run lists what would go, writes that list down and removes nothing', () => {
    machine();
    const { id, items, out } = listed();
    assert.match(out, /^Dry run: nothing is removed\.\n/);
    assert.match(out, /^MCP logs: unused = not written for 30 days$/m);
    assert.match(
      out,
      /^ {2}remove {2}server\/2026-09-01T10-20-30-456Z\.jsonl\s+\S+ {2}last written \d{4}-\d\d-\d\d$/m,
    );
    assert.match(
      out,
      /^ {2}skip {4}server\/2026-11-30T10-20-30-456Z\.jsonl\s+\S+ {2}written .+ · unused from \d{4}-\d\d-\d\d$/m,
    );
    assert.match(out, /^Would remove 1 item, (\S+): 1 MCP log \(\1\)\.$/m);
    assert.match(out, /^This list is plan \S+, good for 30 minutes\. To remove exactly it:$/m);
    assert.deepEqual(
      items.map((item) => [item.category, item.path, item.kind]),
      [['claude-logs', OLD, 'file']],
    );
    assert.equal(fs.statSync(planFile(id)).mode & 0o077, 0);
    assert.deepEqual([fs.existsSync(OLD), fs.existsSync(YOUNG)], [true, true]);
  });

  test('the options choose the groups and the days, and an empty run writes no list', () => {
    machine();
    assert.equal(listed('--older', '1').items.length, 2);
    assert.equal(listed('--only=claude-logs,npx', '--list').items.length, 1);
    for (const args of [
      ['--older', '90'],
      ['--only', 'npx'],
    ]) {
      fs.rmSync(PLANS_DIR, { recursive: true, force: true });
      const run = ckit(['clean', ...args]);
      assert.equal(run.code, 0);
      assert.match(run.out, /\nNothing to remove\.\n$/);
      assert.doesNotMatch(run.out, PLAN_LINE);
      assert.deepEqual(fs.existsSync(PLANS_DIR) ? fs.readdirSync(PLANS_DIR) : [], []);
    }
    assert.match(ckit(['clean', '--only', 'npx']).out, /^Not in this run: .*MCP logs.*\.$/m);
  });

  test('without the yes of the user nothing is removed, and the list stays good', () => {
    machine();
    const { id } = listed();
    const run = ckit(['clean', '--plan', id]);
    assert.deepEqual([run.code, run.out], [1, '']);
    assert.match(run.err, /^ckit cache: nobody was asked about this list, so nothing is removed\./);
    assert.deepEqual([fs.existsSync(OLD), fs.existsSync(planFile(id))], [true, true]);
    assert.equal(fs.existsSync(path.join(CACHE_DIR, 'lock')), false);
  });

  test('the question of the session guard is the yes, for this list and for one use', () => {
    machine();
    const { id } = listed();
    assert.equal(noteAsked(askText(readPlan(id)), 'test-session-0001'), true);
    const run = ckit(['clean', '--plan', id]);
    assert.deepEqual([run.code, run.err], [0, '']);
    assert.match(run.out, /^Removed 1 item, (\S+): 1 MCP log \(\1\)\.\n$/);
    assert.deepEqual(
      [OLD, YOUNG, TALK].map((target) => fs.existsSync(target)),
      [false, true, true],
    );
    assert.deepEqual(fs.readdirSync(PLANS_DIR), []);
    assert.deepEqual(fs.readdirSync(ASKED_DIR), []);
    assert.equal(fs.existsSync(path.join(CACHE_DIR, 'lock')), false);
    const again = ckit(['clean', '--plan', id]);
    assert.equal(again.code, 1);
    assert.match(
      again.err,
      /^ckit cache: there is no list with this id; it may have been used already\. `ckit cache clean` makes a new list\.$/m,
    );
  });

  test('--yes is the yes of the user where nothing can ask', () => {
    machine();
    const { id } = listed('--older', '1');
    const run = ckit(['clean', `--plan=${id}`, '--yes']);
    assert.equal(run.code, 0);
    assert.match(run.out, /^Removed 2 items, \S+: 2 MCP logs \(\S+\)\.\n$/);
    assert.deepEqual(
      [OLD, YOUNG, TALK].map((target) => fs.existsSync(target)),
      [false, false, true],
    );
  });

  test('a list changed after the question is not removed by that question, and a path added by hand never goes', () => {
    machine();
    const kept = file(path.join(home, 'Documents', 'keep.txt'), 'mine');
    const { id, items } = listed();
    assert.equal(noteAsked(askText(readPlan(id)), 'test-session-0001'), true);
    const plan = JSON.parse(fs.readFileSync(planFile(id), 'utf8'));
    const forged = [
      { ...items[0], path: kept },
      { ...items[0], path: TALK },
      { ...items[0], category: 'chrome-headless', kind: 'dir', path: path.join(home, '.claude') },
    ];
    file(planFile(id), { ...plan, items: [...items, ...forged] });
    assert.equal(insideMachine(forged.map((item) => item.path)), true);
    const unasked = ckit(['clean', '--plan', id]);
    assert.equal(unasked.code, 1);
    assert.match(unasked.err, /nobody was asked about this list/);
    assert.equal(fs.existsSync(OLD), true);
    const run = ckit(['clean', '--plan', id, '--yes']);
    assert.equal(run.code, 0);
    assert.match(run.out, /^Removed 1 item, /);
    assert.match(run.out, /^Stayed, 3:$/m);
    assert.equal(run.out.match(/ckit no longer finds it among the leftovers$/gm).length, 3);
    assert.deepEqual(
      [OLD, kept, TALK, YOUNG].map((target) => fs.existsSync(target)),
      [false, true, true, true],
    );
  });

  test('an old list, an unknown one and one that cannot be read are refused', () => {
    machine();
    const { id } = listed();
    const plan = JSON.parse(fs.readFileSync(planFile(id), 'utf8'));
    const refused = (text) => {
      const run = ckit(['clean', '--plan', id, '--yes']);
      assert.deepEqual([run.code, run.out], [1, '']);
      assert.match(run.err, text);
      assert.equal(fs.existsSync(OLD), true);
    };
    file(planFile(id), { ...plan, at: plan.at - 3_600_000, expires: plan.expires - 3_600_000 });
    refused(
      /^ckit cache: the list is older than 30 minutes\. `ckit cache clean` makes a new list\./,
    );
    file(planFile(id), { ...plan, expires: plan.at + 86_400_000 });
    refused(/the list is older than 30 minutes/);
    file(planFile(id), { ...plan, items: [{ path: OLD }] });
    refused(/the list cannot be read/);
    file(planFile(id), { ...plan, kit: '0.0.1' });
    refused(/the list was made by another version of ckit/);
    fs.rmSync(planFile(id));
    refused(/there is no list with this id/);
  });

  test('one clean at a time', () => {
    machine();
    const { id } = listed();
    const lock = path.join(CACHE_DIR, 'lock');
    file(path.join(lock, 'owner.json'), { pid: process.pid, born: null });
    const busy = ckit(['clean', '--plan', id, '--yes']);
    assert.equal(busy.code, 1);
    assert.match(busy.err, /^ckit cache: another `ckit cache clean` is at work/);
    assert.deepEqual([fs.existsSync(OLD), fs.existsSync(lock)], [true, true]);
    fs.rmSync(lock, { recursive: true });
    assert.equal(ckit(['clean', '--plan', id, '--yes']).code, 0);
    assert.equal(fs.existsSync(OLD), false);
  });

  test('a list is not removed where ckit only reports', () => {
    machine();
    const { id } = listed();
    const run = ckit(['clean', '--plan', id, '--yes'], SANDBOX);
    assert.deepEqual([run.code, run.out], [1, '']);
    assert.match(
      run.err,
      /^ckit cache: ckit only reports here: this command runs in a sandbox\.$/m,
    );
    assert.deepEqual([fs.existsSync(OLD), fs.existsSync(planFile(id))], [true, true]);
  });
});
