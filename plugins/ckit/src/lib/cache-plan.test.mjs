// Run: node --test src/lib/cache-plan.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import {
  age,
  cleanUp,
  DEAD,
  dir,
  DOMAIN,
  endChildren,
  ENV,
  file,
  hold,
  home,
  HOST,
  insideMachine,
  outside,
  places,
  PLATFORM,
  program,
  rowsOf,
  runsFrom,
  seen,
  tick,
  WAIT,
} from './cache-fixture.mjs';

const { CACHE_DIR, planFile, PLANS_DIR, ASKED_DIR, readPlan } = await import('./cache-call.mjs');
const { stampOf, tombOf } = await import('./cache-items.mjs');
const plans = await import('./cache-plan.mjs');
const { snapshot } = await import('./cache-procs.mjs');
const { candidates, makeContext, refusal, scan } = await import('./cache-scan.mjs');
const { hasProc } = await import('./procfs.mjs');
const { pluginVersion } = await import('./version.mjs');

const NOW = Date.now();
const UID = process.getuid();
const LIVE = DEAD + 1;
const A = 'scoped_dirAAAAAA';
const B = 'scoped_dirBBBBBB';

after(cleanUp);
afterEach(endChildren);
beforeEach(() => {
  for (const target of [home, outside, ENV.CLAUDE_KIT_STATE_DIR])
    fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(home);
  fs.mkdirSync(outside);
});

// A context as the command builds it, for a machine whose process list the test wrote.
const contextOf =
  ({ rows = [], cache = {} } = {}) =>
  (options = {}) =>
    makeContext({
      env: { ...process.env },
      cache,
      host: HOST,
      platform: PLATFORM,
      domain: DOMAIN,
      readsNoted: () => true,
      alive: (pid) => pid === LIVE || pid === process.pid,
      snap: snapshot({ rows: rowsOf(...rows), proc: hasProc(), lsof: seen() }),
      ...options,
    });
const REFUSED = refusal(contextOf()());
const chromeParts = (name) => [
  path.join(places.chromeConfig, name),
  path.join(places.chromeCache, name),
];
const logFile = (name) => path.join(places.logs, '-srv-project', 'mcp-logs-server', name);

function machine() {
  for (const name of [A, B]) {
    const [config, cache] = chromeParts(name);
    file(path.join(config, 'Default', 'Cookies'), 'c'.repeat(3000));
    file(path.join(cache, 'Cache', 'data_0'), 'd'.repeat(5000));
  }
  age(places.chromeConfig, 3);
  age(places.chromeCache, 3);
  age(file(logFile('2026-09-01T10-20-30-456Z.jsonl'), 'y'.repeat(900)), 60);
  age(file(logFile('2026-11-30T10-20-30-456Z.jsonl'), 'y'.repeat(900)), 2);
}
function listOf(options = {}) {
  const { groups } = scan(contextOf()(options), { refused: null });
  const plan = plans.writePlan(candidates(groups), options);
  assert.equal(insideMachine(plan.items.map((item) => item.path)), true);
  return plan;
}
const labels = (entries) => entries.map((entry) => `${entry.category}:${entry.label}`).sort();
const both = (name) => ['cache', 'profile'].map((side) => `chrome-headless:${name} (${side})`);
const chromeRow = { pid: LIVE, ppid: 1, uid: UID, start: NOW, args: '/opt/google/chrome/chrome' };

describe('the list of a dry run', () => {
  test('it holds what is needed to find each item again, and nothing else', () => {
    machine();
    const plan = listOf({ only: ['chrome-headless'], older: 2 });
    assert.match(plan.id, /^[a-z0-9]+-[a-f0-9]{6}$/);
    assert.deepEqual(
      [plan.version, plan.uid, plan.host, plan.kit, plan.expires - plan.at],
      [1, UID, os.hostname(), pluginVersion(), 30 * 60_000],
    );
    assert.deepEqual(plan.options, { only: ['chrome-headless'], older: 2 });
    assert.equal(plan.items.length, 4);
    assert.deepEqual(Object.keys(plan.items[0]), [
      'category',
      'path',
      'kind',
      'bytes',
      'stamp',
      'lastUse',
    ]);
    const stat = fs.statSync(planFile(plan.id));
    assert.equal(stat.mode & 0o077, 0);
    assert.equal(fs.statSync(PLANS_DIR).mode & 0o077, 0);
    assert.deepEqual(readPlan(plan.id).plan, plan);
  });

  test('a list of another user, machine or version of ckit is not used', () => {
    machine();
    const plan = listOf();
    assert.equal(plans.loadPlan(plan.id).ok, true);
    const rewrite = (fields) => file(planFile(plan.id), { ...plan, ...fields });
    assert.match(plans.loadPlan((rewrite({ uid: UID + 1 }), plan.id)).why, /another user/);
    assert.match(plans.loadPlan((rewrite({ host: 'elsewhere' }), plan.id)).why, /another machine/);
    assert.match(plans.loadPlan((rewrite({ kit: '0.0.1' }), plan.id)).why, /another version/);
    assert.match(plans.loadPlan('zzz999-ffffff').why, /no list with this id/);
  });

  test('a list is used once', () => {
    machine();
    const plan = listOf();
    const claimed = plans.claimPlan(plan.id);
    assert.equal(claimed, path.join(PLANS_DIR, `${plan.id}.claimed`));
    assert.equal(fs.existsSync(claimed), true);
    assert.equal(plans.claimPlan(plan.id), null);
    assert.match(plans.loadPlan(plan.id).why, /may have been used already/);
  });

  test('lists and notes of yesterday are swept, younger ones stay', () => {
    const old = age(file(path.join(PLANS_DIR, 'old111-aaaaaa.json'), '{}'), 2);
    const claimed = age(file(path.join(PLANS_DIR, 'old222-bbbbbb.claimed'), '{}'), 2);
    const note = age(file(path.join(ASKED_DIR, 'old111-aaaaaa.json'), '{}'), 2);
    const young = age(file(path.join(PLANS_DIR, 'new333-cccccc.json'), '{}'), 0.5);
    plans.prunePlans();
    assert.deepEqual(
      [old, claimed, note, young].map((target) => fs.existsSync(target)),
      [false, false, false, true],
    );
  });
});

describe('one clean at a time', () => {
  const owner = path.join(CACHE_DIR, 'lock', 'owner.json');

  test('a lock held by a live call is respected', () => {
    assert.equal(plans.takeLock(), true);
    assert.equal(JSON.parse(fs.readFileSync(owner, 'utf8')).pid, process.pid);
    assert.equal(plans.takeLock(), false);
    plans.dropLock();
    assert.equal(plans.takeLock(), true);
    plans.dropLock();
  });

  test('a lock whose owner is gone is taken over', () => {
    file(owner, { pid: DEAD, born: '1' });
    assert.equal(plans.takeLock(), true);
    assert.equal(JSON.parse(fs.readFileSync(owner, 'utf8')).pid, process.pid);
    plans.dropLock();
  });

  test('a lock without an owner is taken over only when it is old', () => {
    const lock = dir(CACHE_DIR, 'lock');
    assert.equal(plans.takeLock(), false);
    const before = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, before, before);
    assert.equal(plans.takeLock(), true);
    plans.dropLock();
    assert.equal(fs.existsSync(lock), false);
  });
});

describe('removeItem', () => {
  const itemOf = (target, kind) => ({
    path: target,
    kind,
    stamp: stampOf(fs.lstatSync(target), kind),
  });
  const ID = 'abc123-0a1b2c';

  test('a file and a folder are removed, and no renamed folder is left', () => {
    const single = file(path.join(home, 'x', 'one.jsonl'));
    const folder = dir(home, 'x', 'folder');
    file(path.join(folder, 'deep', 'a.txt'));
    plans.removeItem(itemOf(single, 'file'), ID);
    plans.removeItem(itemOf(folder, 'dir'), ID);
    assert.deepEqual(fs.readdirSync(path.join(home, 'x')), []);
  });

  test('a link inside a folder is removed as a link: its target stays', () => {
    const victim = file(path.join(outside, 'victim', 'keep.txt'), 'keep');
    const folder = dir(home, 'x', 'folder');
    fs.symlinkSync(path.dirname(victim), path.join(folder, 'link'));
    fs.symlinkSync(victim, path.join(folder, 'file-link'));
    plans.removeItem(itemOf(folder, 'dir'), ID);
    assert.equal(fs.existsSync(folder), false);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
  });

  test('another folder or a link under the listed name is not touched', () => {
    const folder = dir(home, 'x', 'folder');
    const listed = itemOf(folder, 'dir');
    fs.rmdirSync(folder);
    tick();
    file(path.join(dir(home, 'x', 'other'), 'new.txt'));
    fs.renameSync(path.join(home, 'x', 'other'), folder);
    assert.throws(() => plans.removeItem(listed, ID), { code: 'CHANGED' });
    assert.equal(fs.existsSync(path.join(folder, 'new.txt')), true);
    const victim = dir(outside, 'victim');
    file(path.join(victim, 'keep.txt'));
    const linked = path.join(home, 'x', 'linked');
    fs.symlinkSync(victim, linked);
    const asDir = { path: linked, kind: 'dir', stamp: itemOf(victim, 'dir').stamp };
    assert.throws(() => plans.removeItem(asDir, ID), { code: 'CHANGED' });
    assert.throws(() => plans.removeItem(itemOf(linked, 'dir'), ID), { code: 'CHANGED' });
    assert.throws(() => plans.removeItem(itemOf(linked, 'file'), ID), { code: 'CHANGED' });
    const single = file(path.join(home, 'x', 'grows.jsonl'), 'one line');
    const before = itemOf(single, 'file');
    fs.appendFileSync(single, '\nanother line');
    assert.throws(() => plans.removeItem(before, ID), { code: 'CHANGED' });
    assert.equal(fs.existsSync(single), true);
    assert.equal(fs.existsSync(path.join(victim, 'keep.txt')), true);
  });

  test('a taken trash name stops the removal before anything is renamed', () => {
    const folder = dir(home, 'x', 'folder');
    file(path.join(folder, 'a.txt'));
    dir(tombOf(folder, ID));
    assert.throws(
      () => plans.removeItem(itemOf(folder, 'dir'), ID),
      /name it would be removed under/,
    );
    assert.equal(fs.existsSync(path.join(folder, 'a.txt')), true);
  });

  test('a folder that already carries a trash name is removed in place', () => {
    const tomb = dir(`${path.join(home, 'x', 'folder')}.ckit-trash-old111-aaaaaa`);
    file(path.join(tomb, 'a.txt'));
    plans.removeItem(itemOf(tomb, 'dir'), ID);
    assert.deepEqual(fs.readdirSync(path.join(home, 'x')), []);
  });

  test('an item that is gone throws ENOENT, which the caller reads as "already gone"', () => {
    const gone = { path: path.join(home, 'nothing'), kind: 'dir', stamp: { dev: 1, ino: 1 } };
    assert.throws(() => plans.removeItem(gone, ID), { code: 'ENOENT' });
  });
});

describe('applyPlan', { skip: REFUSED ? `this machine only reports: ${REFUSED}` : false }, () => {
  const apply = (plan, options = {}, more = {}) =>
    plans.applyPlan(plan, { contextOf: contextOf(options), ...more });
  const left = () => [
    ...fs.readdirSync(places.chromeConfig).map((name) => `config/${name}`),
    ...fs.readdirSync(places.chromeCache).map((name) => `cache/${name}`),
    ...fs.readdirSync(path.dirname(logFile('x'))).map((name) => `log/${name}`),
  ];

  test('what is on the list and still a leftover is removed, the rest of the machine stays', () => {
    machine();
    const keep = file(path.join(places.config, 'projects', '-srv-p', 'talk.jsonl'), 'history');
    const plan = listOf();
    const receipt = apply(plan);
    assert.deepEqual(labels(receipt.removed), [
      ...both(A),
      ...both(B),
      'claude-logs:server/2026-09-01T10-20-30-456Z.jsonl',
    ]);
    assert.deepEqual([receipt.plan, receipt.skipped, receipt.failed], [plan.id, [], []]);
    assert.deepEqual(left(), ['log/2026-11-30T10-20-30-456Z.jsonl']);
    assert.equal(fs.readFileSync(keep, 'utf8'), 'history');
    assert.ok(receipt.removed.every((entry) => entry.bytes > 0));
  });

  test('a profile a browser took after the list was made stays, with both its parts', () => {
    machine();
    const plan = listOf();
    fs.symlinkSync(`${HOST}-${LIVE}`, path.join(chromeParts(A)[0], 'SingletonLock'));
    age(chromeParts(A)[0], 3);
    const receipt = apply(plan, { rows: [chromeRow] });
    assert.deepEqual(labels(receipt.skipped), both(A));
    assert.match(receipt.skipped[0].why, /a browser holds its lock/);
    assert.equal(receipt.removed.length, 3);
    assert.deepEqual(
      left().filter((name) => name.includes(A)),
      [`config/${A}`, `cache/${A}`],
    );
  });

  test('a folder written again after the list was made stays', () => {
    machine();
    const plan = listOf();
    file(path.join(chromeParts(B)[1], 'Cache', 'data_1'), 'fresh');
    const receipt = apply(plan);
    assert.deepEqual(labels(receipt.skipped), both(B));
    assert.match(receipt.skipped[0].why, /^written /);
    assert.equal(fs.existsSync(path.join(chromeParts(B)[1], 'Cache', 'data_1')), true);
  });

  test('a folder replaced under the same name stays, and one that is gone is only noted', () => {
    machine();
    const plan = listOf();
    const [config, cache] = chromeParts(A);
    fs.rmSync(config, { recursive: true });
    tick();
    file(path.join(config, 'Default', 'Cookies'), 'another browser');
    age(config, 3);
    fs.rmSync(cache, { recursive: true });
    const receipt = apply(plan);
    assert.deepEqual(receipt.skipped.map((entry) => entry.why).sort(), [
      'it is already gone',
      'it was replaced after the list was made',
    ]);
    assert.equal(
      fs.readFileSync(path.join(config, 'Default', 'Cookies'), 'utf8'),
      'another browser',
    );
    assert.equal(receipt.removed.length, 3);
  });

  test('a path added to the list by hand is never removed', () => {
    machine();
    const plan = listOf();
    const documents = file(path.join(home, 'Documents', 'thesis.txt'), 'years of work');
    const victim = file(path.join(outside, 'victim', 'keep.txt'), 'keep');
    const talks = dir(places.config, 'projects');
    const forged = [path.dirname(documents), path.dirname(victim), talks, home].map((target) => ({
      category: 'chrome-headless',
      path: target,
      kind: 'dir',
      bytes: 1,
      stamp: stampOf(fs.lstatSync(target), 'dir'),
      lastUse: 0,
    }));
    const receipt = apply({ ...plan, items: [...plan.items, ...forged] });
    assert.equal(receipt.removed.length, 5);
    assert.deepEqual(
      receipt.skipped.map((entry) => entry.why),
      Array(4).fill('ckit no longer finds it among the leftovers'),
    );
    assert.equal(fs.readFileSync(documents, 'utf8'), 'years of work');
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
    assert.equal(fs.existsSync(talks), true);
  });

  test('a group that is no longer cleaned gives nothing up', () => {
    machine();
    const plan = listOf();
    const receipt = apply(plan, { cache: { clean: ['claude-logs'] } });
    assert.deepEqual(labels(receipt.removed), [
      'claude-logs:server/2026-09-01T10-20-30-456Z.jsonl',
    ]);
    assert.deepEqual(
      [...new Set(receipt.skipped.map((entry) => entry.why))],
      ['its group is not cleaned in this run'],
    );
  });

  test('the thresholds of the dry run are the ones the removal judges by', () => {
    machine();
    assert.equal(listOf({ older: 10 }).items.length, 1);
    const plan = listOf({ older: 3 });
    let asked = null;
    const spy = (options) => contextOf()((asked = options));
    assert.equal(plans.applyPlan(plan, { contextOf: spy }).removed.length, 5);
    assert.deepEqual(asked, { only: null, older: 3 });
  });

  test('the machine is looked at again for every batch', () => {
    machine();
    const plan = listOf();
    let looks = 0;
    const counting = (options) => (looks++, contextOf()(options));
    const receipt = plans.applyPlan(plan, { contextOf: counting, batch: 2 });
    assert.equal(receipt.removed.length, 5);
    assert.equal(looks, 3);
  });

  test('a folder left renamed by an interrupted clean goes with the next list', () => {
    machine();
    const [config] = chromeParts(A);
    const tomb = tombOf(config, 'old111-aaaaaa');
    fs.renameSync(config, tomb);
    const plan = listOf();
    assert.equal(
      plan.items.some((item) => item.path === tomb),
      true,
    );
    const receipt = apply(plan);
    assert.deepEqual([receipt.skipped, receipt.failed], [[], []]);
    assert.deepEqual(left(), ['log/2026-11-30T10-20-30-456Z.jsonl']);
  });

  test(
    'a removal that fails is reported, and the folder keeps its trash name',
    { skip: UID === 0 },
    () => {
      machine();
      const [config] = chromeParts(A);
      const locked = path.join(config, 'Default');
      const plan = listOf();
      fs.chmodSync(locked, 0o555);
      const receipt = apply(plan);
      fs.chmodSync(path.join(tombOf(config, plan.id), 'Default'), 0o755);
      assert.deepEqual(labels(receipt.failed), [`chrome-headless:${A} (profile)`]);
      assert.ok(receipt.failed[0].why);
      assert.equal(fs.existsSync(tombOf(config, plan.id)), true);
      assert.equal(receipt.removed.length, 4);
    },
  );

  test(
    'a binary that a process started after the list was made stays',
    { skip: !hasProc() },
    async () => {
      // To the rules a version is a file with a name; only the one that must run is a program.
      const binary = (version, days, make = (target) => file(target, 'b'.repeat(5000))) => {
        const target = make(path.join(dir(places.versions), version));
        fs.chmodSync(target, 0o755);
        return age(target, days);
      };
      const current = binary('2.1.335', 0.5);
      dir(path.dirname(places.launcher));
      fs.symlinkSync(current, places.launcher);
      binary('2.1.334', 3);
      const spare = binary('2.1.333', 5, program);
      const older = binary('2.1.332', 6);
      const plan = listOf();
      assert.deepEqual(
        plan.items.map((item) => path.basename(item.path)),
        ['2.1.332', '2.1.333'],
      );
      const child = await hold(spare, WAIT);
      const args = `${spare} -e wait`;
      const row = { pid: child.pid, ppid: process.pid, uid: UID, start: NOW, args };
      const receipt = apply(plan, { rows: [row] });
      assert.ok(runsFrom(child.pid, spare), 'the program of this test still runs from its file');
      assert.deepEqual(labels(receipt.skipped), ['claude-versions:2.1.333']);
      assert.match(receipt.skipped[0].why, /1 process runs it/);
      assert.deepEqual(labels(receipt.removed), ['claude-versions:2.1.332']);
      assert.deepEqual([fs.existsSync(spare), fs.existsSync(older)], [true, false]);
    },
  );
});
