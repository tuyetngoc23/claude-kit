// Run: node --test src/cli/guard-grant.test.mjs
// The guard's runner without a cgroup, on memory readings from a file the test rewrites.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readMemory } from '../lib/memory.mjs';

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

// A machine of its own: state, config, runtime directory and memory readings.
function world(name, memoryGuard = {}) {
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
  const write = (file, text) => {
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
  };
  // `swap: false` is a machine whose swap cannot be read, as on macOS.
  const setMemory = ({ availableMB, swapFreeMB = 0, swap = true }) => {
    const kb = (mb) => `${mb * 1024} kB`;
    const sized = swap ? `SwapTotal: ${kb(2000)}\nSwapFree: ${kb(swapFreeMB)}\n` : '';
    write(meminfo, `MemTotal: ${kb(16000)}\nMemAvailable: ${kb(availableMB)}\n${sized}`);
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
  return { dir, setMemory, setVerdict, script, guard, start };
}

// Lives long enough for the runner to measure it twice.
const BRIEF = ['setTimeout(() => process.exit(Number(process.argv[2] ?? 0)), 2500);'];
// Holds real memory the first time it runs; the second time it ends at once.
const HEAVY_ONCE = [
  "import fs from 'node:fs';",
  'const mark = process.argv[2];',
  'if (fs.existsSync(mark)) process.exit(0);',
  "fs.writeFileSync(mark, '');",
  'const held = Buffer.alloc(300 * 1048576, 1);',
  'setInterval(() => held[0], 1000);',
];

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
});
