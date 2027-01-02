// Run: node --test src/cli/guard-grant.test.mjs
// The guard's runner without a cgroup, on memory readings from a file the test rewrites.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readMemory, readPressure } from '../lib/memory.mjs';
import { isAlive } from '../lib/scope.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-grant-')));
const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
// The line as the scripts of other projects read it.
const SUMMARY = /memory-guard: \S+ exit (\d+) in \d+s · peak \S+ \(cap \S+\)[^\n]*/;
// A job that holds real memory is not started on a machine that has little to spare.
const short = (readMemory().availableMB ?? 0) < 1500 ? 'the machine is short of memory' : false;
const started = [];

after(() => {
  for (const child of started) if (child.exitCode === null) child.kill('SIGTERM');
  fs.rmSync(base, { recursive: true, force: true });
});

// A machine of its own: state, config, runtime directory and memory readings. With `described`
// off the readings are those of the machine the test runs on.
function world(name, memoryGuard = {}, { described = true } = {}) {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, 'run'), { recursive: true });
  const config = path.join(dir, 'config.json');
  const meminfo = path.join(dir, 'meminfo');
  const pressure = path.join(dir, 'pressure');
  fs.writeFileSync(config, JSON.stringify({ memoryGuard }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^CLAUDE_KIT_/.test(key)) delete env[key];
  Object.assign(env, {
    CLAUDE_KIT_NO_SYSTEMD: '1',
    CLAUDE_KIT_ROOT: dir,
    CLAUDE_KIT_STATE_DIR: path.join(dir, 'state'),
    CLAUDE_KIT_CONFIG_DIR: path.join(dir, 'config'),
    CLAUDE_KIT_CONFIG: config,
    CLAUDE_KIT_MEMINFO: meminfo,
    CLAUDE_KIT_PRESSURE: pressure,
    XDG_RUNTIME_DIR: path.join(dir, 'run'),
    CLAUDE_SESSION_ID: '',
    CLAUDE_CODE_SESSION_ID: 'cccccccc-1111-2222',
  });
  if (!described) for (const key of ['CLAUDE_KIT_MEMINFO', 'CLAUDE_KIT_PRESSURE']) delete env[key];
  const write = (file, text) => {
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
  };
  // `swap: false` is a machine whose swap cannot be read, as on macOS.
  const setMemory = ({ availableMB, swapFreeMB = 0, swap = true, totalMB = 16000 }) => {
    const kb = (mb) => `${mb * 1024} kB`;
    const sized = swap ? `SwapTotal: ${kb(2000)}\nSwapFree: ${kb(swapFreeMB)}\n` : '';
    write(meminfo, `MemTotal: ${kb(totalMB)}\nMemAvailable: ${kb(availableMB)}\n${sized}`);
  };
  const setVerdict = (level) => write(pressure, `level ${level}\n`);
  setMemory({ availableMB: 9000 });
  const script = (file, lines) => {
    const target = path.join(dir, file);
    fs.writeFileSync(target, lines.join('\n'));
    return target;
  };
  const guard = (...args) =>
    spawnSync(process.execPath, [bin, 'guard', ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      env,
    });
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
  // The notes of the jobs that run without a cgroup, as their runners left them.
  const notes = () =>
    fs
      .readdirSync(path.join(dir, 'state'), { recursive: true })
      .filter((name) => /(^|[\\/])plain-\d+\.json$/.test(name))
      .map((name) => JSON.parse(fs.readFileSync(path.join(dir, 'state', name), 'utf8')));
  return { dir, env, setMemory, setVerdict, script, guard, start, notes };
}

// Lives long enough for the runner to measure it twice.
const BRIEF = ['setTimeout(() => process.exit(Number(process.argv[2] ?? 0)), 2500);'];
// Starts a guarded job of the label it is given from inside the job it runs in, and says how
// that one ended. With `after=<file>` in front of the command it waits for that file first.
const NESTED = [
  "import { spawnSync } from 'node:child_process';",
  "import fs from 'node:fs';",
  'const [bin, label, ...job] = process.argv.slice(2);',
  "const gate = job[0].startsWith('after=') ? job.shift().slice(6) : null;",
  'const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);',
  'while (gate && !fs.existsSync(gate)) nap();',
  "const guarded = [bin, 'guard', 'run', '--label', label, '--wait', '60', '--', process.execPath];",
  "const run = spawnSync(process.execPath, [...guarded, ...job], { stdio: 'inherit' });",
  'console.log(`${label} exit ${run.status}`);',
];
// Holds real memory the first time it runs; the second time it ends at once.
const HEAVY_ONCE = [
  "import fs from 'node:fs';",
  'const mark = process.argv[2];',
  'if (fs.existsSync(mark)) process.exit(0);',
  "fs.writeFileSync(mark, '');",
  'const held = Buffer.alloc(300 * 1048576, 1);',
  'setInterval(() => held[0], 1000);',
];
// Runs until the file it is given exists, so a test decides when the job is over.
const UNTIL_TOLD = [
  "import fs from 'node:fs';",
  'setInterval(() => fs.existsSync(process.argv[2]) && process.exit(0), 100);',
];
// Asks the guard from inside the job it runs in, then stays until the file it is given exists.
// The runner notes its job once `ps` has answered, which may take longer than this one's start.
const ASK = [
  "import { spawnSync } from 'node:child_process';",
  "import fs from 'node:fs';",
  'const [bin, until, ...args] = process.argv.slice(2);',
  'const { CLAUDE_KIT_STATE_DIR: state, CLAUDE_KIT_GUARD_UNIT: unit } = process.env;',
  'while (!fs.existsSync(`${state}/jobs/${unit}.json`))',
  '  await new Promise((next) => setTimeout(next, 20));',
  "spawnSync(process.execPath, [bin, 'guard', ...args], { stdio: 'inherit' });",
  'setInterval(() => fs.existsSync(until) && process.exit(0), 100);',
];

// Starts a helper that leads a process group of its own, as Playwright and Puppeteer start their
// browser, and ends it before it ends itself.
const WITH_HELPER = [
  "import { spawn } from 'node:child_process';",
  "const hold = 'const held = Buffer.alloc(300 * 1048576, 1); setInterval(() => held[0], 1000);';",
  "const helper = spawn(process.execPath, ['-e', hold], { detached: true, stdio: 'ignore' });",
  "helper.on('exit', () => process.exit(0));",
  "setTimeout(() => helper.kill('SIGKILL'), 3500);",
];
// Starts itself once more in the group of the job, says which helper that one has, and ends first.
const LEAVES_KEEPER = [
  "import { spawn } from 'node:child_process';",
  "const stay = ['-e', 'setInterval(() => {}, 1000)'];",
  "if (process.argv[2] === 'keep') {",
  "  const helper = spawn(process.execPath, stay, { detached: true, stdio: 'ignore' });",
  '  console.log(`helper ${helper.pid}`);',
  '} else {',
  "  const keep = [process.argv[1], 'keep'];",
  "  const keeper = spawn(process.execPath, keep, { stdio: ['ignore', 'pipe', 'inherit'] });",
  "  keeper.stdout.once('data', (text) => {",
  '    process.stdout.write(text);',
  '    process.exit(0);',
  '  });',
  '}',
];

const MAC_COUNTERS = [
  'Pages free',
  'Pages active',
  'Pages inactive',
  'Pages speculative',
  'Pages wired down',
  'Pages purgeable',
  'File-backed pages',
  'Anonymous pages',
  'Pages occupied by compressor',
];
// What a real Mac says about its memory, in MB, beside the verdict it gives on it.
function macReadings() {
  const text = spawnSync('vm_stat', { encoding: 'utf8' }).stdout ?? '';
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1]) || 0;
  const counted = (name) => {
    const pages = new RegExp(`^${name}:\\s+(\\d+)\\.`, 'm').exec(text)?.[1];
    const mb = pages == null ? '?' : Math.round((Number(pages) * page) / 1048576);
    return `${name.replace(/^Pages /, '')} ${mb}M`;
  };
  const { totalMB, availableMB } = readMemory();
  return [
    `RAM ${totalMB}M`,
    `available ${availableMB}M`,
    `verdict ${readPressure().level}`,
    ...MAC_COUNTERS.map(counted),
  ].join(' · ');
}

describe('what a job asks for', () => {
  test('follows what its last runs used, per label and command', () => {
    const machine = world('measured');
    const light = machine.script('light.mjs', BRIEF);
    const other = machine.script('other.mjs', BRIEF);
    const run = (...args) => machine.guard('run', '--label', 'tests', '--', ...args);
    const first = run(process.execPath, light);
    assert.equal(first.status, 0);
    assert.match(first.stdout, /tests started · holds back 2\.5G · /);
    const summary = SUMMARY.exec(first.stdout);
    assert.equal(summary?.[1], '0', first.stdout);
    assert.match(summary[0], /peak \d+M \(cap 3\.5G\) · held at exit/);
    // The same command now asks for what it used plus a margin, another command for the default.
    const second = run(process.execPath, light);
    const asked = Number(/holds back (\d+)M · /.exec(second.stdout)?.[1]);
    assert.ok(asked >= 128 && asked < 600, second.stdout);
    assert.match(run(process.execPath, other).stdout, /holds back 2\.5G · /);
    assert.match(machine.guard('status').stdout, /^peaks: tests \d+M /m);
  });

  test('a browser run that ends by itself counts like any run that came through', () => {
    const machine = world('browser');
    const light = machine.script('light.mjs', BRIEF);
    const run = () => machine.guard('run', '--label', 'chrome', '--', process.execPath, light);
    assert.match(run().stdout, /chrome started · holds back 512M · /);
    const asked = Number(/holds back (\d+)M · /.exec(run().stdout)?.[1]);
    assert.ok(asked >= 128 && asked < 400, String(asked));
  });

  test('a run that failed says nothing about what the job needs', () => {
    const machine = world('failed');
    const light = machine.script('light.mjs', BRIEF);
    const run = () => machine.guard('run', '--label', 'build', '--', process.execPath, light, '3');
    assert.equal(run().status, 3);
    assert.match(run().stdout, /build started · holds back 3\.0G · /);
  });

  test('a reserve given by hand is taken, but never below the smallest grant', () => {
    const machine = world('reserve');
    const light = machine.script('light.mjs', BRIEF);
    const run = (reserve) =>
      machine.guard('run', '--label', 'tests', '--reserve', reserve, '--', process.execPath, light);
    assert.match(run('700').stdout, /holds back 700M · /);
    assert.match(run('1').stdout, /holds back 128M · /);
  });
});

describe('a job that waits', () => {
  test('is listed by status until it starts or gives up', async () => {
    const machine = world('waiting', { hopelessWaitSeconds: 0 });
    machine.setMemory({ availableMB: 500 });
    const light = machine.script('light.mjs', BRIEF);
    const run = machine.start(
      'run',
      '--label',
      'build',
      '--wait',
      '30',
      '--',
      process.execPath,
      light,
    );
    await run.saw(/waiting for memory \(needs 3\.0G, free for jobs -1\.5G\)/);
    assert.match(
      machine.guard('status').stdout,
      /^waiting: build needs 3\.0G \(\d+s, no running job will give that much back\)$/m,
    );
    machine.setMemory({ availableMB: 9000 });
    assert.equal(await run.exit, 0);
    assert.match(machine.guard('status').stdout, /^waiting: none$/m);
  });

  test('leaves the queue when it is interrupted', async () => {
    const machine = world('interrupted', { hopelessWaitSeconds: 0 });
    machine.setMemory({ availableMB: 500 });
    const light = machine.script('light.mjs', BRIEF);
    const run = machine.start(
      'run',
      '--label',
      'build',
      '--wait',
      '30',
      '--',
      process.execPath,
      light,
    );
    await run.saw(/waiting for memory/);
    assert.match(machine.guard('status').stdout, /^waiting: build /m);
    run.child.kill('SIGTERM');
    await run.exit;
    assert.match(machine.guard('status').stdout, /^waiting: none$/m);
  });

  test('free swap counts as room for jobs, as far as the setting allows', () => {
    const light = (machine) => machine.script('light.mjs', BRIEF);
    const run = (machine) =>
      machine.guard(
        'run',
        '--label',
        'build',
        '--wait',
        '1',
        '--',
        process.execPath,
        light(machine),
      );
    const credited = world('credit', { hopelessWaitSeconds: 0 });
    credited.setMemory({ availableMB: 4200, swapFreeMB: 2000 });
    assert.equal(run(credited).status, 0);
    assert.match(credited.guard('status').stdout, /free for jobs 3\.1G, 1000M of it swap credit/);
    const plain = world('no-credit', { hopelessWaitSeconds: 0, swapCredit: 0 });
    plain.setMemory({ availableMB: 4200, swapFreeMB: 2000 });
    assert.equal(run(plain).status, 75);
  });
});

describe('a machine that runs short', () => {
  test(
    'stops a job, and a test run then waits for memory and runs once more',
    { skip: short },
    async () => {
      const machine = world('shed', { hopelessWaitSeconds: 0 });
      const heavy = machine.script('heavy.mjs', HEAVY_ONCE);
      const mark = path.join(machine.dir, 'ran-once');
      const job = [process.execPath, heavy, mark];
      const run = machine.start('run', '--label', 'tests', '--wait', '60', '--', ...job);
      await run.saw(/tests started/);
      machine.setMemory({ availableMB: 500 });
      await run.saw(/runs once more/);
      machine.setMemory({ availableMB: 9000 });
      assert.equal(await run.exit, 0);
      const out = run.out();
      // Which of the two the guard saw depends on whether it had read the machine before it fell.
      assert.match(
        out,
        /tests was stopped to keep the machine responsive \((almost no memory was available|available memory was falling fast) and swap was full\), \d+s after its start\. It waits for memory and runs once more/,
      );
      // Only the run that counts prints the line the callers read.
      assert.equal(out.match(/memory-guard: tests exit /g).length, 1);
      assert.equal(SUMMARY.exec(out)?.[1], '0');
    },
  );

  test(
    'a job that cannot simply be run again ends with exit code 75',
    { skip: short },
    async () => {
      const machine = world('shed-once');
      const heavy = machine.script('heavy.mjs', HEAVY_ONCE);
      const job = [process.execPath, heavy, path.join(machine.dir, 'ran-once')];
      const run = machine.start('run', '--label', 'install', '--', ...job);
      await run.saw(/install started/);
      machine.setMemory({ availableMB: 500 });
      assert.equal(await run.exit, 75);
      assert.equal(SUMMARY.exec(run.out())?.[1], '75');
      assert.match(
        run.out(),
        /install was stopped to keep the machine responsive .*The job itself did not fail/,
      );
      assert.doesNotMatch(run.out(), /runs once more|exceeded its cap/);
    },
  );

  test('leaves a job alone while swap still has room', { skip: short }, async () => {
    const machine = world('swap-room');
    const heavy = machine.script('heavy.mjs', HEAVY_ONCE);
    const job = [process.execPath, heavy, path.join(machine.dir, 'ran-once')];
    const run = machine.start('run', '--label', 'install', '--idle', '6', '--', ...job);
    await run.saw(/install started/);
    machine.setMemory({ availableMB: 500, swapFreeMB: 1500 });
    // Nothing stops it for memory: it ends because it goes unused.
    assert.equal(await run.exit, 143);
    assert.match(run.out(), /install was not used for 6s/);
    assert.doesNotMatch(run.out(), /keep the machine responsive/);
  });
});

describe('a job started inside another job', () => {
  // By default the numbers have room for the outer job and no more: 2652 MB above the floor.
  const nested = (name, availableMB = 4700) => {
    const machine = world(name, { hopelessWaitSeconds: 1 });
    machine.setMemory({ availableMB });
    const [nest, light] = [machine.script('nest.mjs', NESTED), machine.script('light.mjs', BRIEF)];
    return { machine, nest, light, go: path.join(machine.dir, 'go') };
  };
  const tests = ['run', '--label', 'tests', '--wait', '20', '--', process.execPath];

  test('starts as a part of that job: the room kept for the job is not held against it', () => {
    const { machine, nest, light } = nested('part');
    const run = machine.guard(...tests, nest, bin, 'typecheck', light);
    const out = `${run.stdout}${run.stderr}`;
    assert.equal(run.status, 0, out);
    assert.match(out, /^typecheck exit 0$/m);
    assert.match(
      out,
      /^memory-guard: typecheck starts as a part of tests, the job it runs in: it needs 1\.5G, and the room kept for tests is not held against it, which leaves 2\.6G for jobs\nmemory-guard: typecheck started · holds back 1\.5G · /m,
    );
    assert.doesNotMatch(out, /waiting for memory/);
  });

  test('three deep, it is a part of both jobs around it', () => {
    const { machine, nest, light } = nested('deep', 5200);
    const run = machine.guard(...tests, nest, bin, 'build', nest, bin, 'typecheck', light);
    const out = `${run.stdout}${run.stderr}`;
    assert.equal(run.status, 0, out);
    assert.match(out, /^memory-guard: build starts as a part of tests, the job it runs in: /m);
    // Told of the build alone, it would wait for the tests, which wait for the build.
    assert.match(out, /^memory-guard: typecheck starts as a part of build, the job it runs in: /m);
    assert.match(out, /^typecheck exit 0$/m);
    assert.match(out, /^build exit 0$/m);
  });

  test('waits for a job that is no part of its line, and names that job alone', async () => {
    const { machine, nest, light, go } = nested('beside', 9000);
    const done = path.join(machine.dir, 'done');
    const until = machine.script('until-told.mjs', UNTIL_TOLD);
    const build = machine.start('run', '--label', 'build', '--', process.execPath, until, done);
    await build.saw(/build started/);
    const run = machine.start(...tests, nest, bin, 'typecheck', `after=${go}`, light);
    await run.saw(/tests started/);
    machine.setMemory({ availableMB: 5000 });
    fs.writeFileSync(go, '');
    await run.saw(
      /waiting for memory \(needs 1\.5G, free for jobs -?\d+M as a part of tests\); running: build by session [^,\n]*\n/,
    );
    fs.writeFileSync(done, '');
    assert.equal(await build.exit, 0, build.out());
    assert.equal(await run.exit, 0, run.out());
    assert.match(run.out(), /^memory-guard: typecheck starts as a part of tests, the job it /m);
    assert.match(run.out(), /^typecheck exit 0$/m);
  });

  test('is given up on when the machine itself is short: the job it runs in gives nothing back', async () => {
    const { machine, nest, light, go } = nested('short', 9000);
    const run = machine.start(...tests, nest, bin, 'typecheck', `after=${go}`, light);
    await run.saw(/tests started/);
    machine.setMemory({ availableMB: 2500 });
    fs.writeFileSync(go, '');
    assert.equal(await run.exit, 0, run.out());
    assert.match(run.out(), /^typecheck exit 75$/m);
    assert.match(
      run.out(),
      /gave up after \d+s: needs 1\.5G, free for jobs 452M as a part of tests, and no other running job will give that much back\. Largest users of memory: /,
    );
  });

  test('two jobs that each wait for a job of their own do not wait for each other', async () => {
    const { machine, nest, light, go } = nested('lines', 9000);
    const later = path.join(machine.dir, 'later');
    const build = ['run', '--label', 'build', '--wait', '20', '--', process.execPath];
    const first = machine.start(...tests, nest, bin, 'typecheck', `after=${go}`, light);
    const second = machine.start(...build, nest, bin, 'typecheck', `after=${later}`, light);
    await Promise.all([first.saw(/tests started/), second.saw(/build started/)]);
    // Room for one type-check, and each of the two jobs holds back more than that.
    machine.setMemory({ availableMB: 5000 });
    fs.writeFileSync(go, '');
    await first.saw(
      /waiting for memory \(needs 1\.5G, free for jobs -?\d+M as a part of tests\); running: build by session /,
    );
    fs.writeFileSync(later, '');
    assert.equal(await second.exit, 0, second.out());
    // The tests end after their own type-check, which waits: they are no job to wait for.
    assert.match(
      second.out(),
      /^memory-guard: typecheck starts as a part of build, the job it runs in: it needs 1\.5G, and the room kept for build is not held against it, nor is that kept for tests, which waits for a job of its own, which leaves 2\.9G for jobs$/m,
    );
    // Two jobs that start in one moment may wait for the start lock: that is no wait for memory.
    assert.doesNotMatch(second.out(), /waiting for memory \(needs /);
    assert.match(second.out(), /^typecheck exit 0$/m);
    assert.equal(await first.exit, 0, first.out());
    assert.match(first.out(), /^typecheck exit 0$/m);
  });

  test('on a machine that is short neither waits for the other: each is given up on', async () => {
    const { machine, nest, light, go } = nested('lines-short', 9000);
    const later = path.join(machine.dir, 'later');
    const build = ['run', '--label', 'build', '--wait', '20', '--', process.execPath];
    const first = machine.start(...tests, nest, bin, 'typecheck', `after=${go}`, light);
    const second = machine.start(...build, nest, bin, 'typecheck', `after=${later}`, light);
    await Promise.all([first.saw(/tests started/), second.saw(/build started/)]);
    // Without the build there is 14 MB too little, and the build would give back more than that.
    machine.setMemory({ availableMB: 3570 });
    fs.writeFileSync(go, '');
    await first.saw(
      /waiting for memory \(needs 1\.5G, free for jobs -[\d.]+G as a part of tests\); running: build by session /,
    );
    fs.writeFileSync(later, '');
    assert.equal(await second.exit, 0, second.out());
    assert.match(second.out(), /^typecheck exit 75$/m);
    assert.match(
      second.out(),
      /gave up after \d+s: needs 1\.5G, free for jobs 1\.5G as a part of build, and no other running job will give that much back; not waited for: tests, which waits for a job of its own\. Largest users of memory: [^\n]*\. Waiting will not help: run it again once tests has ended, tell the user what to close, or narrow the job\.$/m,
    );
    // The tests are not waited for either, so their type-check does not wait out its minute.
    assert.equal(await first.exit, 0, first.out());
    assert.match(first.out(), /^typecheck exit 75$/m);
    assert.match(
      first.out(),
      /gave up after \d+s: needs 1\.5G, free for jobs 1\.5G as a part of tests, and no other running job will give that much back/,
    );
  });

  test('status asked from inside a job answers for a job started there', async () => {
    const { machine, go } = nested('status');
    const ask = machine.script('ask.mjs', ASK);
    const run = machine.start(...tests, ask, bin, go, 'status');
    await run.saw(
      /^budget: floor 2\.0G · free for jobs 2\.6G as a part of tests · running 1: tests by session /m,
    );
    // Asked from beside the job, the room kept for it is taken.
    assert.match(
      machine.guard('status').stdout,
      /^budget: floor 2\.0G · free for jobs \d+M · running 1: tests by session /m,
    );
    fs.writeFileSync(go, '');
    assert.equal(await run.exit, 0, run.out());
  });

  // Where no process can be read for its marker, as on macOS, the note of the inner job tells.
  test('a job that is killed takes the job started inside it with it', async () => {
    const { machine, nest } = nested('killed', 9000);
    machine.env.CLAUDE_KIT_NO_PROCFS = '1';
    const until = machine.script('until-told.mjs', UNTIL_TOLD);
    const never = path.join(machine.dir, 'never');
    const outer = ['run', '--label', 'install', '--', process.execPath];
    const run = machine.start(...outer, nest, bin, 'default', until, never);
    await run.saw(/default started/);
    const notes = machine.notes();
    const mine = notes.find((note) => note.runner === run.child.pid);
    const inner = notes.find((note) => note !== mine);
    assert.deepEqual(inner.around, [mine.unit]);
    try {
      // As the guard stops a job on a machine that is short: the whole group at once, and the
      // runner of the inner job with it.
      process.kill(-mine.group, 'SIGKILL');
      assert.equal(await run.exit, 137, run.out());
      assert.equal(isAlive(inner.group), false, run.out());
      assert.match(run.out(), /memory-guard: install exit 137 in [^\n]* · leftovers killed [1-9]/);
      assert.deepEqual(machine.notes(), []);
    } finally {
      if (isAlive(inner.group)) process.kill(-inner.group, 'SIGKILL');
    }
  });
});

describe('a process of the job that leads a group of its own', () => {
  // Without /proc no marker tells whose process it is: only its place under the job does.
  const apart = (name) => {
    const machine = world(name);
    machine.env.CLAUDE_KIT_NO_PROCFS = '1';
    return machine;
  };

  test('its memory counts as memory of the job', { skip: short }, () => {
    const machine = apart('helper-memory');
    const job = [process.execPath, machine.script('helper.mjs', WITH_HELPER)];
    const run = machine.guard('run', '--label', 'tests', '--', ...job);
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    const peakMB = Number(/ · peak (\d+)M /.exec(run.stdout)?.[1]);
    assert.ok(peakMB >= 300, run.stdout);
  });

  test('it ends with the job, also when the first process of the job is gone by then', () => {
    const machine = apart('helper-end');
    const job = [process.execPath, machine.script('keeper.mjs', LEAVES_KEEPER)];
    const run = machine.guard('run', '--label', 'default', '--', ...job);
    const helper = Number(/^helper (\d+)$/m.exec(run.stdout)?.[1]);
    try {
      assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
      assert.match(run.stdout, / · leftovers killed 2 · /);
      assert.equal(isAlive(helper), false);
    } finally {
      if (helper && isAlive(helper)) process.kill(helper, 'SIGKILL');
    }
  });
});

describe('a machine that gives its own verdict on memory, as macOS does', () => {
  test(
    'stops a job once the verdict has been critical for some seconds, and starts none meanwhile',
    { skip: short },
    async () => {
      const machine = world('verdict', { hopelessWaitSeconds: 0 });
      machine.setMemory({ availableMB: 9000, swap: false });
      machine.setVerdict('warning');
      const heavy = machine.script('heavy.mjs', HEAVY_ONCE);
      const job = [process.execPath, heavy, path.join(machine.dir, 'ran-once')];
      const run = machine.start('run', '--label', 'tests', '--wait', '60', '--', ...job);
      await run.saw(/tests started/);
      // A warning stops nothing; the status line names the verdict.
      assert.match(machine.guard('status').stdout, / · pressure warning · /);
      machine.setVerdict('critical');
      await run.saw(/waiting for memory \(memory pressure \(the system reports it as critical\)\)/);
      machine.setVerdict('normal');
      assert.equal(await run.exit, 0);
      const out = run.out();
      assert.match(
        out,
        /tests was stopped to keep the machine responsive \(the system reported critical memory pressure\), \d+s after its start\. It waits for memory and runs once more/,
      );
      assert.equal(out.match(/memory-guard: tests exit /g).length, 1);
      assert.equal(SUMMARY.exec(out)?.[1], '0');
    },
  );

  test('a build that is killed there is not run again: nothing capped it', () => {
    const machine = world('verdict-killed');
    machine.setMemory({ availableMB: 9000, swap: false });
    machine.setVerdict('normal');
    const run = machine.guard('run', '--label', 'build', '--', 'sh', '-c', 'kill -KILL $$');
    assert.equal(run.status, 137, `${run.stdout}${run.stderr}`);
    assert.equal(run.stdout.match(/memory-guard: build started /g)?.length, 1, run.stdout);
    assert.equal(SUMMARY.exec(run.stdout)?.[1], '137');
    assert.doesNotMatch(run.stdout, /runs once more|exceeded its cap/);
  });

  // A Mac with 7 GB: about 3 G can be handed out, which leaves 1 G above the floor. No job of a
  // default size fits into that, so the numbers alone would never let one start.
  const smallMac = (name, verdict) => {
    const machine = world(name, { hopelessWaitSeconds: 1 });
    machine.setMemory({ totalMB: 7168, availableMB: 3072, swap: false });
    machine.setVerdict(verdict);
    return machine;
  };
  const typecheck = (machine, ...job) =>
    machine.guard('run', '--label', 'typecheck', '--wait', '20', '--', process.execPath, ...job);

  test('with little memory a job that is alone starts while the verdict is normal', () => {
    const machine = smallMac('alone', 'normal');
    const run = typecheck(machine, machine.script('light.mjs', BRIEF));
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.match(
      run.stdout,
      /^memory-guard: typecheck starts on the system's verdict: it needs 1\.5G and the numbers leave 1\.0G for jobs, but the system reports its memory as normal and no other job runs\nmemory-guard: typecheck started · holds back 1\.5G · /,
    );
    assert.match(
      machine.guard('status').stdout,
      /^budget: floor 2\.0G · free for jobs 1\.0G · running 0 · while the system reports its memory as normal, one job at a time starts whatever is free$/m,
    );
  });

  test('with a warning the numbers decide, and the refusal names the verdict', () => {
    const machine = smallMac('warned', 'warning');
    const run = typecheck(machine, machine.script('light.mjs', BRIEF));
    assert.equal(run.status, 75, `${run.stdout}${run.stderr}`);
    assert.match(
      run.stderr,
      /gave up after \d+s: needs 1\.5G, free for jobs 1\.0G \(the system reports memory pressure: warning\), and no running job will give that much back/,
    );
    assert.doesNotMatch(run.stdout, /typecheck started/);
    assert.doesNotMatch(machine.guard('status').stdout, /one job at a time/);
  });

  test('two jobs take turns there: the second waits for the first and is not given up on', async () => {
    const machine = smallMac('turns', 'normal');
    const job = machine.script('until-told.mjs', UNTIL_TOLD);
    const over = path.join(machine.dir, 'over');
    const first = machine.start('run', '--label', 'tests', '--', process.execPath, job, over);
    await first.saw(/tests starts on the system's verdict[^\n]*\n[^\n]*tests started/);
    const second = machine.start(
      ...['run', '--label', 'typecheck', '--wait', '60', '--'],
      ...[process.execPath, job, over],
    );
    await second.saw(
      /waiting for memory \(needs 1\.5G, free for jobs -[\d.]+[MG]; waits for its turn\); running: tests /,
    );
    assert.match(
      machine.guard('status').stdout,
      /^waiting: typecheck needs 1\.5G \(\d+s, waits for its turn\)$/m,
    );
    // Longer than the guard takes to give up on a job that waiting cannot help.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    fs.writeFileSync(over, '');
    assert.deepEqual([await first.exit, await second.exit], [0, 0], second.out());
    assert.match(second.out(), /typecheck starts on the system's verdict/);
    assert.doesNotMatch(second.out(), /gave up/);
  });

  test('a job that stays up, as a dev server does, keeps no other job waiting there', async () => {
    const machine = smallMac('beside-a-server', 'normal');
    const job = machine.script('until-told.mjs', UNTIL_TOLD);
    const over = path.join(machine.dir, 'over');
    const server = machine.start('run', '--label', 'serve', '--', process.execPath, job, over);
    await server.saw(/serve started/);
    const run = typecheck(machine, machine.script('light.mjs', BRIEF));
    fs.writeFileSync(over, '');
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    assert.match(
      run.stdout,
      /typecheck starts on the system's verdict: [^\n]* and only jobs that stay up run beside it\n/,
    );
    assert.equal(await server.exit, 0);
  });

  test('a job started inside another job shares the turn of that job there', () => {
    const machine = smallMac('nested', 'normal');
    const nest = machine.script('nest.mjs', NESTED);
    const run = machine.guard(
      ...['run', '--label', 'tests', '--wait', '20', '--'],
      ...[process.execPath, nest, bin, 'typecheck', machine.script('light.mjs', BRIEF)],
    );
    const out = `${run.stdout}${run.stderr}`;
    assert.equal(run.status, 0, out);
    assert.match(out, /^typecheck exit 0$/m);
    assert.match(
      out,
      /^memory-guard: typecheck starts on the system's verdict: it needs 1\.5G and the numbers leave 1\.0G for jobs, but the system reports its memory as normal, it is a part of tests \(the job it runs in\) and no other job runs$/m,
    );
    assert.doesNotMatch(out, /waits for its turn|gave up/);
  });

  test('two jobs that each wait for a job of their own take turns there', async () => {
    const machine = smallMac('lines-in-turn', 'normal');
    const [nest, light] = [machine.script('nest.mjs', NESTED), machine.script('light.mjs', BRIEF)];
    const [go, later] = [path.join(machine.dir, 'go'), path.join(machine.dir, 'later')];
    // Both ask for so little that the numbers let them run side by side.
    const outer = (label) => ['run', '--label', label, '--reserve', '200', '--', process.execPath];
    const first = machine.start(...outer('tests'), nest, bin, 'typecheck', `after=${go}`, light);
    const second = machine.start(
      ...[...outer('verify'), nest, bin],
      ...['typecheck', `after=${later}`, light],
    );
    await Promise.all([first.saw(/tests started/), second.saw(/verify started/)]);
    fs.writeFileSync(go, '');
    await first.saw(
      /waiting for memory \(needs 1\.5G, free for jobs \d+M as a part of tests; waits for its turn\); running: verify by session /,
    );
    fs.writeFileSync(later, '');
    assert.equal(await second.exit, 0, second.out());
    assert.match(
      second.out(),
      /^memory-guard: typecheck starts on the system's verdict: it needs 1\.5G and the numbers leave 1\.0G for jobs, but the system reports its memory as normal, it is a part of verify \(the job it runs in\) and no other job runs, apart from tests, which waits for a job of its own$/m,
    );
    assert.doesNotMatch(second.out(), /waiting for memory \(needs |gave up/);
    assert.equal(await first.exit, 0, first.out());
    assert.match(first.out(), /typecheck starts on the system's verdict/);
    assert.match(first.out(), /^typecheck exit 0$/m);
    assert.doesNotMatch(first.out(), /gave up/);
  });

  // No Mac runs the suite but the macOS runners: this is the rule on a real one, and its line
  // is the only measurement of one, the numbers beside the verdict the system gives on them.
  test(
    "on a real Mac a job that is alone starts, or the refusal names the system's verdict",
    { skip: process.platform === 'darwin' ? false : 'needs macOS' },
    (t) => {
      const machine = world('real-mac', { hopelessWaitSeconds: 1 }, { described: false });
      t.diagnostic(`mac readings: ${macReadings()}`);
      const run = typecheck(machine, machine.script('light.mjs', BRIEF));
      const out = `${run.stdout}${run.stderr}`;
      t.diagnostic(`mac readings: the guard said: ${out.split('\n')[0]}`);
      if (run.status === 0) assert.match(run.stdout, /typecheck started/);
      else {
        assert.equal(run.status, 75, out);
        assert.match(
          out,
          /the system (reports it as critical|reports memory pressure: warning|reported critical memory pressure)/,
        );
      }
    },
  );
});
