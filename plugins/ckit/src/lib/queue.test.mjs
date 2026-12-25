// Run: node --test src/lib/queue.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-queue-')));
process.env.XDG_RUNTIME_DIR = path.join(base, 'run');
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
delete process.env.CLAUDE_KIT_UNIT_PREFIX;
fs.mkdirSync(process.env.XDG_RUNTIME_DIR);
const queue = await import('./queue.mjs');
const { startTicks } = await import('./scope.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

const moduleUrl = new URL('./queue.mjs', import.meta.url).href;
const elsewhere = (code) =>
  spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: process.env,
  }).stdout.trim();
const sleeper = async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await new Promise((resolve) => child.on('spawn', resolve));
  return child;
};
// Starts `count` processes that run `code` at the same instant and adds up what they print.
const together = async (code, count) => {
  const at = Date.now() + 700;
  const runs = Array.from({ length: count }, () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, String(at)], {
      env: process.env,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    return new Promise((resolve) => child.on('close', () => resolve(Number(out.trim()) || 0)));
  });
  return (await Promise.all(runs)).reduce((sum, won) => sum + won, 0);
};
const backdate = (file, ms) => {
  const then = new Date(Date.now() - ms);
  fs.utimesSync(file, then, then);
};

describe('start lock', () => {
  const tryLock = `const q = await import(${JSON.stringify(moduleUrl)}); console.log(q.acquireLock());`;

  test('is held by one guard at a time', () => {
    assert.equal(queue.acquireLock(), true);
    assert.equal(elsewhere(tryLock), 'false');
    queue.releaseLock();
    assert.equal(fs.existsSync(queue.LOCK_DIR), false);
    assert.equal(elsewhere(`${tryLock} q.releaseLock();`), 'true');
  });

  test('a lock whose holder has died is taken over once it has settled', () => {
    fs.mkdirSync(queue.LOCK_DIR);
    fs.writeFileSync(path.join(queue.LOCK_DIR, 'pid'), '99999999');
    assert.equal(queue.acquireLock(), false);
    backdate(queue.LOCK_DIR, 5000);
    assert.equal(queue.acquireLock(), true);
    queue.releaseLock();
  });

  test('a lock held by a living guard is left alone for two minutes', () => {
    fs.mkdirSync(queue.LOCK_DIR);
    fs.writeFileSync(path.join(queue.LOCK_DIR, 'pid'), String(process.ppid));
    backdate(queue.LOCK_DIR, 40_000);
    assert.equal(queue.acquireLock(), false);
    backdate(queue.LOCK_DIR, 130_000);
    assert.equal(queue.acquireLock(), true);
    queue.releaseLock();
  });

  test('a lock without a holder is taken over after half a minute', () => {
    fs.mkdirSync(queue.LOCK_DIR);
    backdate(queue.LOCK_DIR, 5000);
    assert.equal(queue.acquireLock(), false);
    backdate(queue.LOCK_DIR, 40_000);
    assert.equal(queue.acquireLock(), true);
    queue.releaseLock();
  });

  test('a guard lets go only of a lock that is still its own', () => {
    assert.equal(queue.acquireLock(), true);
    // Taken over by another guard while this one was slow.
    fs.writeFileSync(path.join(queue.LOCK_DIR, 'pid'), String(process.ppid));
    queue.releaseLock();
    assert.equal(fs.existsSync(queue.LOCK_DIR), true);
    fs.rmSync(queue.LOCK_DIR, { recursive: true });
  });

  test('of several guards that find a stale lock at once, one takes it', async () => {
    const code = `const q = await import(${JSON.stringify(moduleUrl)}); const at = Number(process.argv[1]); while (Date.now() < at); console.log(q.acquireLock() ? 1 : 0);`;
    for (let round = 0; round < 3; round++) {
      fs.mkdirSync(queue.LOCK_DIR);
      fs.writeFileSync(path.join(queue.LOCK_DIR, 'pid'), '99999999');
      backdate(queue.LOCK_DIR, 5000);
      const winners = await together(code, 5);
      assert.equal(winners, 1, `round ${round}`);
      fs.rmSync(queue.LOCK_DIR, { recursive: true, force: true });
    }
  });
});

describe('order of waiting jobs', () => {
  for (const scoped of [true, false]) {
    const where = scoped ? 'the runtime directory' : 'the state directory';
    test(`jobs that came earlier are counted ahead, in ${where}`, async () => {
      const line = queue.openQueue(scoped);
      const dir = scoped
        ? path.join(process.env.XDG_RUNTIME_DIR, 'ckit-guard.waiting')
        : path.join(process.env.CLAUDE_KIT_STATE_DIR, 'memory-guard', 'waiting');
      assert.equal(line.aheadMB(), 0);
      line.note({ needMB: 1000, label: 'tests' });
      assert.deepEqual(fs.readdirSync(dir), [`${process.pid}.json`]);
      const other = await sleeper();
      const entry = (since, more = {}) =>
        fs.writeFileSync(
          path.join(dir, `${other.pid}.json`),
          JSON.stringify({
            born: startTicks(other.pid),
            needMB: 4400,
            label: 'build',
            since,
            ...more,
          }),
        );
      entry(Date.now() - 120_000);
      assert.equal(line.aheadMB(), 4400);
      assert.equal(line.waiters().length, 2);
      entry(Date.now() - 120_000, { hopeless: true });
      assert.equal(line.aheadMB(), 0);
      // A job that has not waited long yet may still be overtaken.
      entry(Date.now() - 20_000);
      assert.equal(line.aheadMB(), 0);
      entry(Date.now() + 60_000);
      assert.equal(line.aheadMB(), 0);
      entry(Date.now() - 120_000, { born: 'not-this-process' });
      assert.equal(line.aheadMB(), 0);
      other.kill('SIGKILL');
      await new Promise((resolve) => other.on('exit', resolve));
      entry(Date.now() - 120_000);
      backdate(path.join(dir, `${other.pid}.json`), 5000);
      assert.equal(line.aheadMB(), 0);
      assert.deepEqual(fs.readdirSync(dir), [`${process.pid}.json`]);
      line.leave();
      assert.deepEqual(fs.readdirSync(dir), []);
    });
  }

  test('a waiting job names the jobs it was started in, and the others read them', async () => {
    const line = queue.openQueue(false);
    const dir = path.join(process.env.CLAUDE_KIT_STATE_DIR, 'memory-guard', 'waiting');
    line.note({ needMB: 1000, label: 'typecheck', around: ['plain-1', 'plain-2'] });
    const mine = JSON.parse(fs.readFileSync(path.join(dir, `${process.pid}.json`), 'utf8'));
    assert.deepEqual(mine.around, ['plain-1', 'plain-2']);
    // The jobs it runs in itself are nothing it has to be told of.
    assert.deepEqual(line.hosts(), []);
    const other = await sleeper();
    const file = path.join(dir, `${other.pid}.json`);
    const entry = (more) => {
      const waiter = {
        born: startTicks(other.pid),
        needMB: 500,
        label: 'build',
        since: Date.now(),
      };
      fs.writeFileSync(file, JSON.stringify({ ...waiter, ...more }));
    };
    entry({ around: ['plain-7', 'plain-8'] });
    assert.deepEqual(line.hosts(), ['plain-7', 'plain-8']);
    // A waiting job of an older ckit names none, and neither does an entry that is no list.
    entry({});
    assert.deepEqual(line.hosts(), []);
    entry({ around: 'plain-7' });
    assert.deepEqual(line.hosts(), []);
    other.kill('SIGKILL');
    await new Promise((resolve) => other.on('exit', resolve));
    // A job that is gone waits for nothing: the job it ran in is waited for again.
    entry({ around: ['plain-7'] });
    assert.deepEqual(line.hosts(), []);
    line.leave();
    fs.rmSync(file, { force: true });
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe('mark of a stopped job', () => {
  test('lets one runner stop a job and holds the others back for a moment', () => {
    const now = Date.now();
    assert.equal(queue.readShed(true), null);
    assert.equal(queue.claimShed(true, { unit: 'ckit-mg-a-tests-1', why: 'memory' }, now), true);
    assert.deepEqual(queue.readShed(true), { at: now, unit: 'ckit-mg-a-tests-1', why: 'memory' });
    assert.equal(
      queue.claimShed(true, { unit: 'ckit-mg-b-build-2', why: 'memory' }, now + 1000),
      false,
    );
    assert.equal(queue.readShed(true).unit, 'ckit-mg-a-tests-1');
    const later = now + queue.SHED_COOLDOWN_MS;
    assert.equal(
      queue.claimShed(true, { unit: 'ckit-mg-b-build-2', why: 'pressure' }, later),
      true,
    );
    assert.equal(queue.readShed(true).unit, 'ckit-mg-b-build-2');
    // The first job's runner still finds why it was stopped, until it has read it.
    assert.equal(queue.readShed(true, 'ckit-mg-a-tests-1').why, 'memory');
    queue.forgetShed(true, 'ckit-mg-a-tests-1');
    assert.equal(queue.readShed(true, 'ckit-mg-a-tests-1').unit, 'ckit-mg-b-build-2');
  });

  test('of several runners that see the shortage at once, one stops a job', async () => {
    const stopped = path.join(process.env.XDG_RUNTIME_DIR, 'ckit-guard.stopped');
    const code = `const q = await import(${JSON.stringify(moduleUrl)}); const at = Number(process.argv[1]); while (Date.now() < at); console.log(q.claimShed(true, { unit: 'u' + process.pid, why: 'memory' }) ? 1 : 0);`;
    for (let round = 0; round < 3; round++) {
      // An old mark is what every runner finds when the machine runs short again.
      fs.writeFileSync(
        stopped,
        JSON.stringify({ at: Date.now() - 60_000, unit: 'old', why: 'memory' }),
      );
      assert.equal(await together(code, 5), 1, `round ${round}`);
    }
  });

  test('a mark that cannot be read stops nothing for longer than a moment', () => {
    const file = path.join(process.env.CLAUDE_KIT_STATE_DIR, 'memory-guard', 'stopped');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{');
    assert.equal(queue.claimShed(false, { unit: 'plain-1', why: 'memory' }), false);
    backdate(file, 10_000);
    assert.equal(queue.claimShed(false, { unit: 'plain-1', why: 'memory' }), true);
    assert.equal(queue.readShed(false).unit, 'plain-1');
  });
});

test('a test with its own unit prefix shares nothing with the real guards', () => {
  const code = `const q = await import(${JSON.stringify(moduleUrl)}); console.log(q.LOCK_DIR);`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_KIT_UNIT_PREFIX: 'ckit-it7-' },
  });
  assert.equal(path.basename(run.stdout.trim()), 'ckit-guard.ckit-it7-lock');
  assert.equal(path.basename(queue.LOCK_DIR), 'ckit-guard.lock');
  assert.equal(fileURLToPath(moduleUrl).endsWith('queue.mjs'), true);
});
