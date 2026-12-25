// Run: CLAUDE_KIT_TEST_SYSTEMD=1 node --test src/cli/guard.systemd.test.mjs
// Real scopes under a unit prefix of their own; off unless asked for, as each holds real memory.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { expectedCgroupDir, isAvailable } from '../lib/scope.mjs';

const asked = process.env.CLAUDE_KIT_TEST_SYSTEMD === '1';
const skip = !asked
  ? 'set CLAUDE_KIT_TEST_SYSTEMD=1 to run jobs in real scopes'
  : isAvailable()
    ? false
    : 'no systemd user manager';
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-scopes-')));
const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
const prefix = `ckit-it${process.pid}-`;
const SUMMARY =
  /memory-guard: \S+ exit (\d+) in \d+s · peak (\S+) \(cap \S+\) · granted (\d+)M[^\n]*/;
const started = [];

const units = () =>
  spawnSync(
    'systemctl',
    ['--user', 'list-units', `${prefix}*`, '--all', '--plain', '--no-legend'],
    {
      encoding: 'utf8',
    },
  ).stdout.trim();

after(() => {
  for (const child of started) if (child.exitCode === null) child.kill('SIGTERM');
  if (!skip) spawnSync('systemctl', ['--user', 'stop', `${prefix}*.scope`]);
  fs.rmSync(base, { recursive: true, force: true });
});

// Grows to <MB> in steps once the file <go> exists, holds it for <ms>, then ends. With a <mark>
// it holds memory only the first time it runs.
const ALLOCATOR = [
  "import fs from 'node:fs';",
  'const [mb, holdMs, go, mark] = process.argv.slice(2);',
  'if (mark && fs.existsSync(mark)) process.exit(0);',
  "if (mark) fs.writeFileSync(mark, '');",
  'const chunks = [];',
  'const grow = () => {',
  '  if (!fs.existsSync(go)) return setTimeout(grow, 50);',
  '  if (chunks.length * 16 >= Number(mb)) return setTimeout(() => process.exit(0), Number(holdMs));',
  '  chunks.push(Buffer.alloc(16 * 1048576, 1));',
  '  setTimeout(grow, 20);',
  '};',
  'grow();',
];

// Starts the guarded job it is given from inside the job it runs in, and says how that one ended.
const NESTED = [
  "import { spawnSync } from 'node:child_process';",
  'const [bin, ...inner] = process.argv.slice(2);',
  "const run = spawnSync(process.execPath, [bin, 'guard', 'run', ...inner], { stdio: 'inherit' });",
  'console.log(`inner exit ${run.status}`);',
];

// The memory readings come from a file, so a test decides what the guard believes about the
// machine while the kernel holds each job to its real grant.
function world(name, memoryGuard = {}) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  const config = path.join(dir, 'config.json');
  const meminfo = path.join(dir, 'meminfo');
  const go = path.join(dir, 'go');
  fs.writeFileSync(config, JSON.stringify({ memoryGuard: { swapCredit: 0, ...memoryGuard } }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^CLAUDE_KIT_/.test(key)) delete env[key];
  Object.assign(env, {
    CLAUDE_KIT_UNIT_PREFIX: prefix,
    CLAUDE_KIT_ROOT: dir,
    CLAUDE_KIT_STATE_DIR: path.join(dir, 'state'),
    CLAUDE_KIT_CONFIG_DIR: path.join(dir, 'config'),
    CLAUDE_KIT_CONFIG: config,
    CLAUDE_KIT_MEMINFO: meminfo,
    CLAUDE_KIT_GUARD_TRACE: path.join(dir, 'trace'),
    CLAUDE_SESSION_ID: '',
    CLAUDE_CODE_SESSION_ID: 'cccccccc-1111-2222',
  });
  const setMemory = ({ availableMB, swapFreeMB = 0, totalMB = 16000 }) => {
    const kb = (mb) => `${mb * 1024} kB`;
    const text = `MemTotal: ${kb(totalMB)}\nMemAvailable: ${kb(availableMB)}\nSwapTotal: ${kb(2000)}\nSwapFree: ${kb(swapFreeMB)}\n`;
    fs.writeFileSync(`${meminfo}.tmp`, text);
    fs.renameSync(`${meminfo}.tmp`, meminfo);
  };
  setMemory({ availableMB: 9000 });
  const allocator = path.join(dir, 'alloc.mjs');
  fs.writeFileSync(allocator, ALLOCATOR.join('\n'));
  const start = (...args) => {
    const child = spawn(process.execPath, [bin, 'guard', ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    started.push(child);
    let out = '';
    const waiting = [];
    const feed = (chunk) => {
      out += chunk;
      for (const entry of waiting.filter((item) => item.pattern.test(out))) entry.seen();
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    return {
      child,
      out: () => out,
      exit: new Promise((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal))),
      saw: (pattern, ms = 40_000) =>
        new Promise((resolve, reject) => {
          if (pattern.test(out)) return resolve();
          const timer = setTimeout(
            () => reject(new Error(`did not see ${pattern} in:\n${out}`)),
            ms,
          );
          const entry = {
            pattern,
            seen: () => {
              clearTimeout(timer);
              waiting.splice(waiting.indexOf(entry), 1);
              resolve();
            },
          };
          waiting.push(entry);
        }),
    };
  };
  return {
    dir,
    setMemory,
    start,
    go: () => fs.writeFileSync(go, ''),
    job: (mb, holdMs, mark) => [
      process.execPath,
      allocator,
      String(mb),
      String(holdMs),
      go,
      ...(mark ? [mark] : []),
    ],
    status: () =>
      spawnSync(process.execPath, [bin, 'guard', 'status'], { encoding: 'utf8', env }).stdout,
    events: () =>
      fs
        .readFileSync(path.join(dir, 'trace'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.type),
  };
}

describe('jobs in real scopes', { skip }, () => {
  test('a job whose runner died is not left held at its grant', async () => {
    const machine = world('orphan');
    const flags = ['--label', 'install', '--reserve', '128', '--cap', '900', '--'];
    const held = machine.start('run', ...flags, ...machine.job(300, 500));
    await held.saw(/install started · .* scope \S+/);
    const unit = /scope (\S+)/.exec(held.out())[1];
    held.child.kill('SIGKILL');
    await held.exit;
    // The runner of another job finds the scope without one and lifts its grant to its cap.
    const idle = [process.execPath, '-e', 'setTimeout(() => {}, 20000)'];
    const other = machine.start('run', ...flags, ...idle);
    await other.saw(/install started/);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    machine.go();
    // Held at 128M the job would never reach its 300M; now it does, and ends by itself.
    for (let i = 0; i < 100 && units().includes(unit); i++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(!units().includes(unit), units());
    other.child.kill('SIGTERM');
    assert.equal(await other.exit, 143);
  });

  test('a job that outgrows its grant is given more and ends by itself', async () => {
    const machine = world('extend');
    machine.go();
    const run = machine.start(
      'run',
      '--label',
      'install',
      '--reserve',
      '128',
      '--cap',
      '900',
      '--',
      ...machine.job(300, 1500),
    );
    assert.equal(await run.exit, 0, run.out());
    assert.match(
      run.out(),
      /install started · granted 128M \(cap 900M\) · .* · scope ckit-it\d+-cccccccc-install-\d+/,
    );
    const summary = SUMMARY.exec(run.out());
    assert.equal(summary?.[1], '0', run.out());
    assert.ok(Number(summary[3]) >= 300, `granted ${summary[3]}M`);
    assert.match(summary[2], /^[23]\d\dM$/);
    assert.ok(machine.events().some((event) => event.type === 'extended'));
    assert.equal(units(), '');
  });

  test('a job that outgrows its cap is killed by the kernel, and the guard says so', async () => {
    const machine = world('cap');
    machine.go();
    const run = machine.start(
      'run',
      '--label',
      'install',
      '--reserve',
      '128',
      '--cap',
      '256',
      '--',
      ...machine.job(400, 1500),
    );
    assert.equal(await run.exit, 137, run.out());
    assert.match(
      run.out(),
      /memory-guard: install exit 137 in \d+s · peak \S+ \(cap 256M\) · granted 256M/,
    );
    assert.match(
      run.out(),
      /memory-guard: the job exceeded its cap and was killed\. The cap of 256M comes from --cap, and the guard never raises a cap that somebody set\./,
    );
    assert.match(run.out(), / · held at exit 0M · /);
    assert.doesNotMatch(run.out(), /was stopped|did not fail/);
    assert.equal(units(), '');
  });

  test('a cap that somebody set is a hard limit: a test run killed at it is not run again', async () => {
    const byFlag = world('cap-flag');
    const byConfig = world('cap-config', { budgets: { verify: { cap: 256 } } });
    const cases = [
      [byFlag, ['--label', 'tests', '--cap', '256'], '--cap'],
      [byConfig, ['--label', 'verify-tests'], 'memoryGuard.budgets.verify.cap'],
    ];
    for (const [machine, flags, from] of cases) {
      machine.go();
      const run = machine.start(
        'run',
        ...flags,
        '--reserve',
        '128',
        '--wait',
        '60',
        '--',
        ...machine.job(400, 1500),
      );
      assert.equal(await run.exit, 137, run.out());
      assert.equal(run.out().match(/ started · granted 128M \(cap 256M\)/g)?.length, 1, run.out());
      assert.ok(run.out().includes(`The cap of 256M comes from ${from}, and the guard never`));
      assert.doesNotMatch(run.out(), /runs once more/);
      // A kill at the cap is no measurement: the next run asks for what this one asked for.
      assert.match(machine.status(), /^peaks: none measured yet$/m);
    }
    assert.equal(units(), '');
  });

  test('a test run killed at a cap the guard chose runs once more with a higher cap', async () => {
    // On a machine of 600M the guard has no higher cap to choose. Then the machine grows.
    const machine = world('raised', { floorMB: 0 });
    machine.setMemory({ availableMB: 9000, totalMB: 600 });
    const run = machine.start(
      'run',
      '--label',
      'tests',
      '--reserve',
      '128',
      '--wait',
      '60',
      '--',
      ...machine.job(700, 500),
    );
    await run.saw(/tests started · granted 128M \(cap 600M\)/);
    machine.setMemory({ availableMB: 9000 });
    machine.go();
    await run.saw(
      /tests was killed by the kernel at its cap of 600M, \d+s after its start\. The guard chose that cap\. It waits for memory and runs once more, with a cap of 3\.5G; the output above belongs to the run that was killed\./,
    );
    assert.equal(await run.exit, 0, run.out());
    // The run after the kill starts with as much as the old cap, in a scope of the same name.
    const starts = [
      ...run.out().matchAll(/tests started · granted (\d+)M \(cap (\S+)\) · .* scope (\S+)/g),
    ];
    assert.deepEqual(
      starts.map((match) => [match[1], match[2]]),
      [
        ['128', '600M'],
        ['600', '3.5G'],
      ],
    );
    assert.equal(starts[0][3], starts[1][3]);
    assert.equal(run.out().match(/memory-guard: tests exit /g).length, 1);
    assert.match(
      run.out(),
      /memory-guard: tests exit 0 in \d+s · peak \d+M \(cap 3\.5G\) · granted \S+ · held at exit 0M · /,
    );
    assert.doesNotMatch(run.out(), /exceeded its cap/);
    // Only the run that came through counts as a measurement.
    assert.match(machine.status(), /^peaks: tests \d+M /m);
    assert.equal(units(), '');
  });

  test('a job that needs more than the machine has is stopped before it stalls the machine', async () => {
    const machine = world('blocked');
    const run = machine.start(
      'run',
      '--label',
      'install',
      '--reserve',
      '128',
      '--cap',
      '900',
      '--',
      ...machine.job(300, 1500),
    );
    await run.saw(/install started/);
    // Free swap keeps the machine from counting as short: only this job lacks memory.
    machine.setMemory({ availableMB: 1500, swapFreeMB: 1500 });
    const from = Date.now();
    machine.go();
    assert.equal(await run.exit, 75, run.out());
    assert.ok(Date.now() - from < 14_000, `took ${Date.now() - from}ms`);
    assert.match(
      run.out(),
      /install was stopped: it needed more than the 128M it was granted and the machine had no more to give\. The job itself did not fail/,
    );
    assert.equal(SUMMARY.exec(run.out())?.[1], '75');
    assert.doesNotMatch(run.out(), /exceeded its cap|runs once more/);
    assert.deepEqual(
      machine.events().map((event) => event.type),
      ['blocked'],
    );
    assert.equal(units(), '');
  });

  test('a test run that was held at its grant waits and runs again with a larger one', async () => {
    const machine = world('requeue', { hopelessWaitSeconds: 0 });
    const run = machine.start(
      'run',
      '--label',
      'tests',
      '--reserve',
      '128',
      '--cap',
      '900',
      '--wait',
      '60',
      '--',
      ...machine.job(300, 500),
    );
    await run.saw(/tests started/);
    machine.setMemory({ availableMB: 1500, swapFreeMB: 1500 });
    machine.go();
    await run.saw(/tests was stopped: it needed more than the 128M .* runs once more/);
    machine.setMemory({ availableMB: 9000 });
    assert.equal(await run.exit, 0, run.out());
    // What the stopped run was missing is asked for at the start of the next one.
    const grants = [
      ...run.out().matchAll(/tests started · granted (\d+)M \(cap 900M\) · .* scope (\S+)/g),
    ];
    assert.deepEqual(
      grants.map((match) => match[1]),
      ['128', '900'],
    );
    assert.equal(grants[0][2], grants[1][2]);
    assert.equal(run.out().match(/memory-guard: tests exit /g).length, 1);
    assert.equal(SUMMARY.exec(run.out())?.[1], '0');
  });

  test('a short machine costs the youngest job that can be run again, and the older one goes on', async () => {
    const machine = world('shed', { hopelessWaitSeconds: 0 });
    machine.go();
    const flags = ['--reserve', '400', '--cap', '900', '--wait', '60', '--'];
    const older = machine.start('run', '--label', 'install', ...flags, ...machine.job(300, 14_000));
    await older.saw(/install started/);
    const mark = path.join(machine.dir, 'ran-once');
    const younger = machine.start(
      'run',
      '--label',
      'tests',
      ...flags,
      ...machine.job(300, 60_000, mark),
    );
    await younger.saw(/tests started/);
    assert.match(
      machine.status(),
      /running 2: .*install by session cccccccc \(\S+\): \d+M used \/ \d+M granted \(cap 900M\)/,
    );
    // Both have grown to their size before the machine is called short.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    machine.setMemory({ availableMB: 500 });
    await younger.saw(/tests was stopped to keep the machine responsive \(.* and swap was full\)/);
    machine.setMemory({ availableMB: 9000 });
    assert.equal(await younger.exit, 0, younger.out());
    assert.equal(await older.exit, 0, older.out());
    assert.doesNotMatch(older.out(), /was stopped/);
    assert.equal(younger.out().match(/memory-guard: tests exit /g).length, 1);
    assert.equal(units(), '');
  });

  test('a job started inside another job starts and grows on the room kept for that job', async () => {
    const machine = world('nested');
    // Above the floor there is room for what the outer job is granted and 40 MB more.
    machine.setMemory({ availableMB: 2048 + 2560 + 40 });
    machine.go();
    const nest = path.join(machine.dir, 'nest.mjs');
    fs.writeFileSync(nest, NESTED.join('\n'));
    const inner = ['--label', 'install', '--reserve', '128', '--cap', '900', '--'];
    const run = machine.start(
      ...['run', '--label', 'tests', '--', process.execPath, nest, bin],
      ...[...inner, ...machine.job(300, 1500)],
    );
    assert.equal(await run.exit, 0, run.out());
    assert.match(run.out(), /^inner exit 0$/m);
    assert.match(
      run.out(),
      /^memory-guard: install starts as a part of tests, the job it runs in: it needs 128M, and the room kept for tests is not held against it, which leaves 2\.5G for jobs$/m,
    );
    // Its grant grew on that room as well: held at 128M it would have been stopped as blocked.
    const summary = /memory-guard: install exit 0 in \d+s · peak \S+ \(cap 900M\) · granted (\d+)M/;
    assert.ok(Number(summary.exec(run.out())?.[1]) >= 300, run.out());
    assert.ok(machine.events().some((event) => event.type === 'extended'));
    assert.equal(units(), '');
  });

  test('a job that is killed takes the job started inside it with it', async () => {
    const machine = world('nested-killed');
    machine.go();
    const nest = path.join(machine.dir, 'nest.mjs');
    fs.writeFileSync(nest, NESTED.join('\n'));
    const inner = ['--label', 'default', '--reserve', '128', '--'];
    const run = machine.start(
      ...['run', '--label', 'install', '--reserve', '300', '--', process.execPath, nest, bin],
      ...[...inner, ...machine.job(48, 120_000)],
    );
    await run.saw(/default started/);
    const unit = /install started[^\n]* · scope (\S+)/.exec(run.out())?.[1];
    // As the guard stops a job on a machine that is short, and as the kernel does at a cap: every
    // process of the outer scope at once, the runner of the inner job among them.
    fs.writeFileSync(path.join(expectedCgroupDir(unit), 'cgroup.kill'), '1');
    assert.equal(await run.exit, 137, run.out());
    // The inner job ran in a scope of its own, which that kill did not reach.
    assert.match(run.out(), /memory-guard: install exit 137 in [^\n]* · leftovers killed [1-9]/);
    const left = spawnSync('pgrep', ['-f', path.join(machine.dir, 'alloc.mjs')], {
      encoding: 'utf8',
    });
    assert.equal(left.stdout.trim(), '', run.out());
    assert.equal(units(), '');
  });
});
