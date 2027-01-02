// Run: node --test src/cli/guard.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canSeeSockets } from '../lib/net.mjs';
import { hasProc } from '../lib/procfs.mjs';

const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-guard-')));
process.env.CLAUDE_KIT_STATE_DIR = state;
process.env.CLAUDE_KIT_NO_SYSTEMD = '1';
const memory = await import('../lib/memory.mjs');
const root = await import('../lib/root.mjs');
const scope = await import('../lib/scope.mjs');
const heavy = await import('../lib/heavy.mjs');
const guard = await import('./guard.mjs');
after(() => fs.rmSync(state, { recursive: true, force: true }));

const scripts = { start: 'ng serve', build: 'ng build', test: 'ng test', lint: 'eslint .' };
const label = (command) => heavy.classifyHeavy(command, { scripts })?.label ?? null;

describe('memory', () => {
  test('state lives under the shared kit state dir', () => {
    assert.equal(memory.STATE_DIR, path.join(state, 'memory-guard'));
  });

  test('parses meminfo and pressure', () => {
    const text =
      'MemTotal:       16098100 kB\nMemFree:  10 kB\nMemAvailable:    7642696 kB\nSwapTotal:       2002940 kB\nSwapFree:          24468 kB\n';
    assert.deepEqual(memory.parseMeminfo(text), {
      totalMB: 15721,
      availableMB: 7464,
      swapTotalMB: 1956,
      swapFreeMB: 24,
    });
    assert.deepEqual(memory.parsePressure('some avg10=1.50 avg60=0\nfull avg10=0.25 avg60=0\n'), {
      some10: 1.5,
      full10: 0.25,
      level: null,
    });
    assert.deepEqual(memory.parsePressure(''), { some10: null, full10: null, level: null });
    assert.equal(memory.parsePressure('level critical\n').level, 'critical');
    assert.equal(memory.parsePressure('level awful\n').level, null);
  });

  test('parses what macOS can hand out from vm_stat', () => {
    const text = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                                3632.',
      'Pages active:                            264562.',
      'Pages inactive:                          262188.',
      'Pages speculative:                          561.',
      'Pages wired down:                        141371.',
      '"Translation faults":                1203418889.',
      '',
    ].join('\n');
    assert.equal(memory.parseVmStat(text), 4162);
    assert.equal(memory.parseVmStat(text.replace('16384', '4096')), 1041);
    assert.equal(memory.parseVmStat('Pages free: 12.\n'), null);
    assert.equal(memory.parseVmStat(''), null);
  });

  test('readMemory asks vm_stat on macOS and gives no number when it cannot', () => {
    const bin = path.join(state, 'fake-bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'vm_stat'),
      [
        '#!/bin/sh',
        'echo "Mach Virtual Memory Statistics: (page size of 4096 bytes)"',
        'echo "Pages free: 256000."',
        'echo "Pages inactive: 256000."',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const before = process.env.PATH;
    try {
      process.env.PATH = bin;
      assert.equal(memory.readMemory('darwin').availableMB, 2000);
      fs.rmSync(path.join(bin, 'vm_stat'));
      const unknown = memory.readMemory('darwin');
      assert.equal(unknown.availableMB, null);
      assert.ok(unknown.totalMB > 0);
    } finally {
      process.env.PATH = before;
    }
    assert.ok(memory.readMemory().availableMB > 0, 'this machine reports available memory');
  });

  test('readPressure asks macOS for its own verdict and gives none when it cannot', () => {
    const bin = path.join(state, 'fake-sysctl');
    fs.mkdirSync(bin);
    const answer = (text) =>
      fs.writeFileSync(path.join(bin, 'sysctl'), `#!/bin/sh\necho "${text}"\n`, { mode: 0o755 });
    const before = process.env.PATH;
    try {
      process.env.PATH = bin;
      for (const [text, level] of [
        ['1', 'normal'],
        ['2', 'warning'],
        ['4', 'critical'],
        ['3', null],
        ['constructor', null],
      ]) {
        answer(text);
        assert.deepEqual(memory.readPressure('darwin'), { some10: null, full10: null, level });
      }
      fs.rmSync(path.join(bin, 'sysctl'));
      assert.equal(memory.readPressure('darwin').level, null);
    } finally {
      process.env.PATH = before;
    }
    // On a real Mac the system has to answer, or the guard judges nothing there.
    if (process.platform === 'darwin')
      assert.match(String(memory.readPressure().level), /^(normal|warning|critical)$/);
  });

  test('a machine that a test describes has the verdict the test names', () => {
    const dir = path.join(state, 'described');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'meminfo'), 'MemTotal: 2048 kB\nMemAvailable: 1024 kB\n');
    fs.writeFileSync(path.join(dir, 'pressure'), 'level warning\n');
    try {
      process.env.CLAUDE_KIT_MEMINFO = path.join(dir, 'meminfo');
      assert.equal(memory.readPressure('darwin').level, null);
      process.env.CLAUDE_KIT_PRESSURE = path.join(dir, 'pressure');
      assert.equal(memory.readPressure('darwin').level, 'warning');
      assert.equal(memory.readMemory('darwin').swapFreeMB, null);
    } finally {
      delete process.env.CLAUDE_KIT_MEMINFO;
      delete process.env.CLAUDE_KIT_PRESSURE;
    }
  });

  test('status lines say what the machine can say about swap and pressure', () => {
    const sized = { swapTotalMB: 2000, swapFreeMB: 50 };
    assert.equal(memory.swapText(sized, 'linux'), 'swap used 1.9G/2.0G (full)');
    assert.equal(memory.swapText(sized, 'darwin'), 'swap used 1.9G/2.0G (full)');
    const unknown = { swapTotalMB: null, swapFreeMB: null };
    assert.equal(memory.swapText(unknown, 'darwin'), 'swap sized by the system');
    assert.equal(memory.swapText(unknown, 'linux'), 'swap used ?/?');
    assert.equal(memory.pressureText({ full10: 0.5, level: null }), 'pressure full10 0.5%');
    assert.equal(memory.pressureText({ full10: null, level: 'warning' }), 'pressure warning');
    assert.equal(memory.pressureText({}), 'pressure full10 ?%');
  });

  test('the floor comes from the config only when it is a number', () => {
    assert.equal(memory.floorOf({ memoryGuard: { floorMB: 512 } }), 512);
    assert.equal(memory.floorOf({ memoryGuard: { floorMB: 0 } }), 0);
    assert.equal(memory.floorOf({ memoryGuard: { floorMB: null } }), memory.FLOOR_MB);
    assert.equal(memory.floorOf({ memoryGuard: { floorMB: '512' } }), memory.FLOOR_MB);
    assert.equal(memory.floorOf({ memoryGuard: { floorMB: -1 } }), memory.FLOOR_MB);
    assert.equal(memory.floorOf(undefined), memory.FLOOR_MB);
  });

  test('verify labels fall back to the budget configured for verify', () => {
    const config = { memoryGuard: { budgets: { verify: { cap: 5000 }, tests: { cap: 1 } } } };
    assert.deepEqual(memory.configuredBudget(config, 'verify-tests'), { cap: 5000 });
    assert.deepEqual(memory.configuredBudget(config, 'tests'), { cap: 1 });
    assert.deepEqual(memory.configuredBudget(config, 'build'), {});
    assert.deepEqual(memory.configuredBudget(undefined, 'verify-build'), {});
    // The entry is named to whoever has to change it.
    assert.equal(memory.budgetKey(config, 'verify-tests'), 'verify');
    assert.equal(memory.budgetKey(config, 'tests'), 'tests');
    assert.equal(memory.budgetKey(config, 'build'), null);
    assert.equal(memory.budgetKey(undefined, 'verify-build'), null);
    const own = { memoryGuard: { budgets: { verify: { cap: 5000 }, 'verify-build': {} } } };
    assert.equal(memory.budgetKey(own, 'verify-build'), 'verify-build');
    assert.deepEqual(memory.configuredBudget(own, 'verify-build'), {});
  });

  test('formats sizes and session tags', () => {
    assert.equal(memory.formatMB(512), '512M');
    assert.equal(memory.formatMB(1536), '1.5G');
    assert.equal(memory.formatMB(-2048), '-2.0G');
    assert.equal(memory.formatMB(null), '?');
    assert.equal(memory.sessionTag('ABCDEF12-3456'), 'abcdef12');
    assert.equal(memory.sessionTag(undefined), 'adhoc');
  });

  test('keeps what a command used, per label and command, for its last five runs', () => {
    memory.recordUse('tests', 'node suite', 1234);
    memory.recordUse('tests', 'node suite', 0);
    assert.deepEqual(memory.readUse('tests', 'node suite'), [1234]);
    assert.deepEqual(memory.readUse('tests', 'node other'), []);
    for (const used of [100, 200, 300, 400, 500, 600]) memory.recordUse('build', 'ng build', used);
    assert.deepEqual(memory.readUse('build', 'ng build'), [200, 300, 400, 500, 600]);
    // The shared file keeps its shape for an older ckit that uses the same state directory.
    assert.deepEqual(Object.keys(memory.readPeaks().build), ['peakMB', 'at']);
    assert.equal(memory.readPeaks().build.peakMB, 600);
  });

  test('reads what an older version measured for a label, apart from the new samples', () => {
    const file = path.join(root.PROJECT_STATE_DIR, 'memory-peaks.json');
    const before = memory.readRecent();
    memory.writeJson(file, { ...before, serve: { recent: [555, 4200, 0, 591], at: 'then' } });
    assert.equal(memory.legacyPeak('serve'), 4200);
    assert.equal(memory.legacyPeak('never-run'), 0);
    // A new sample is written beside the old ones and leaves them as they were.
    memory.recordUse('serve', 'next dev', 2100);
    assert.equal(memory.legacyPeak('serve'), 4200);
    assert.deepEqual(memory.readUse('serve', 'next dev'), [2100]);
  });
});

describe('heavy', () => {
  test('classifies heavy commands by label', () => {
    assert.equal(label('ng build --output-path /tmp/x'), 'build');
    assert.equal(label('pnpm start'), 'serve');
    assert.equal(label('pnpm test -- --watch=false'), 'tests');
    assert.equal(label('pnpm run build'), 'build');
    assert.equal(label('node node_modules/@angular/cli/bin/ng.js test --watch=false'), 'tests');
    assert.equal(label('npx -y playwright test'), 'tests');
    assert.equal(label('pnpm dlx @angular/cli@20 build'), 'build');
    assert.equal(label('google-chrome --headless=new --dump-dom "data:text/html,x"'), 'chrome');
    assert.equal(label('google-chrome https://example.com'), null);
    const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    assert.equal(label(`"${mac}" --headless=new --remote-debugging-port=9222`), 'chrome');
    assert.equal(label(`${mac.replaceAll(' ', '\\ ')} --headless=new`), 'chrome');
    assert.equal(label(`"${mac}" https://example.com`), null);
    assert.equal(
      label('"/Applications/Chromium.app/Contents/MacOS/Chromium" --headless'),
      'chrome',
    );
    assert.equal(label('tsc -p tsconfig.json --noEmit'), 'typecheck');
    assert.equal(label('pnpm install'), 'install');
    assert.equal(label('pnpm add -D foo'), 'install');
    assert.equal(label('cd src && ng build'), 'build');
    assert.equal(label('bash -c "ng test --watch=false"'), 'tests');
    assert.equal(label('nice -n 5 timeout 60 ng serve'), 'serve');
    assert.equal(label('caffeinate -i -t 600 npx vitest run'), 'tests');
    assert.equal(label('arch -arch x86_64 -e FOO=1 ng build'), 'build');
    assert.equal(label('script -q /dev/null ng build'), 'build');
    assert.equal(label('gtimeout -k 5 60 taskpolicy -c utility ng serve'), 'serve');
    assert.equal(label('caffeinate -t 600'), null);
    assert.equal(label('for f in a b; do ng build; done'), 'build');
    assert.equal(label('ng test --watch=false && ng build'), 'build');
    assert.equal(label('agy -p hello'), 'agent');
    assert.equal(label('ls -la'), null);
    assert.equal(label('node --test hooks/session-guard.test.mjs'), null);
    assert.equal(label('pnpm exec prettier --check src'), null);
    assert.equal(label('pnpm lint'), null);
    assert.equal(label('ng lint'), 'default');
  });

  test('classifies vite, vitest, storybook and bun commands', () => {
    assert.equal(label('vite build'), 'build');
    assert.equal(label('vitest run src/a.test.ts'), 'tests');
    assert.equal(label('npx vitest related --run src/a.ts'), 'tests');
    assert.equal(label('vite'), 'serve');
    assert.equal(label('storybook dev -p 6006'), 'serve');
    assert.equal(label('storybook build'), 'build');
    assert.equal(label('bun run build'), 'build');
    assert.equal(label('bun test'), 'tests');
    assert.equal(label('bun install'), 'install');
    assert.equal(label('bunx vitest run'), 'tests');
  });

  test('guarded commands are not heavy', () => {
    assert.equal(label('ckit verify abc --tests'), null);
    assert.equal(label('ckit guard run -- ng build'), null);
    assert.equal(label("ckit guard run --shell 'ng build'"), null);
    assert.equal(label('node /opt/plugins/ckit/bin/ckit verify abc --build'), null);
  });

  test('names the command of a dev server, wherever it is wrapped', () => {
    const server = (command) => heavy.classifyHeavy(command, { scripts })?.server ?? null;
    assert.deepEqual(server('npx next dev -p 3100'), { command: 'npx next dev -p 3100' });
    assert.deepEqual(server("cd app && TOKEN='a b' pnpm start > log 2>&1 &"), {
      command: "cd app && TOKEN='a b' pnpm start",
    });
    assert.deepEqual(server('ckit guard run --label serve --wait 30 -- ng serve --port 4201'), {
      command: 'ng serve --port 4201',
    });
    assert.deepEqual(server("ckit guard run --idle 9 --shell 'cd app && vite'"), {
      command: 'cd app && vite',
    });
    assert.deepEqual(server('vite & npx playwright test'), { command: null });
    assert.equal(server('webpack --watch'), null);
    assert.equal(server('ng build --output-path /tmp/x'), null);
    assert.equal(label('ckit serve ensure -- vite'), null);
    assert.equal(label('ckit serve ensure -- vite && ng build'), 'build');
    assert.equal(label('ckit guard run -- vite'), 'serve');
    assert.equal(
      heavy.serveCommand("cd app && TOKEN='a b' pnpm start"),
      "ckit serve ensure --shell 'cd app && TOKEN='\\''a b'\\'' pnpm start'",
    );
  });

  test('an option value is not the sub-command of a server', () => {
    assert.equal(label('vite --port 5174'), 'serve');
    assert.equal(label('vite --mode staging build'), 'build');
    assert.equal(label('vite optimize'), null);
    assert.equal(label('next -p 3100'), 'serve');
    assert.equal(label('next lint --dir src'), null);
    assert.equal(label('storybook -p 6006'), 'serve');
    assert.equal(label('storybook build -o out'), 'build');
  });

  test('a server command that only prints its help or version is not a server', () => {
    assert.equal(label('npx next --version'), null);
    assert.equal(label('vite --help'), null);
    assert.equal(label('npx next dev --help'), null);
    assert.equal(label('ng serve --help'), null);
    assert.equal(label('webpack serve --help'), null);
    assert.equal(label('npx next dev -H 0.0.0.0'), 'serve');
  });

  test('finds the kill commands of a line and nothing that is only text', () => {
    const kills = (command) => heavy.killsIn(command, { scripts }).kills;
    assert.deepEqual(kills('sudo kill -9 12'), [
      { program: 'kill', args: ['-9', '12'], fed: false, chain: 0 },
    ]);
    assert.deepEqual(kills('ls; pgrep -f x | xargs -r -n 1 kill -TERM'), [
      { program: 'kill', args: ['-TERM'], fed: true, chain: 1 },
    ]);
    assert.deepEqual(
      heavy.killsIn('ls; pgrep -f x | xargs kill').commands.map((cmd) => cmd.chain),
      [0, 1, 1],
    );
    assert.deepEqual(kills('bash -c "pkill -f vite"'), [
      { program: 'pkill', args: ['-f', 'vite'], fed: false, chain: 1 },
    ]);
    assert.deepEqual(kills('echo kill 12; grep -n "pkill" notes.md'), []);
    assert.deepEqual(kills("cat <<'EOF'\nkill 12\nEOF"), []);
    assert.equal(label('find . -name "*.spec.ts" | xargs npx jest'), null);
  });

  test('wrapCommand quotes the command for --shell', () => {
    const wrapped = heavy.wrapCommand("echo 'a' && ng build", {
      label: 'build',
      sessionId: 'sid-1234-5678',
    });
    assert.equal(
      wrapped,
      `${heavy.GUARD_COMMAND} run --label build --session sid-1234-5678 --shell 'echo '\\''a'\\'' && ng build'`,
    );
    assert.equal(heavy.GUARD_COMMAND, 'ckit guard');
    assert.equal(label(wrapped), null);
  });
});

describe('scope', () => {
  test('unit names and descriptions round-trip', () => {
    assert.equal(scope.unitName('abcd1234', 'verify', 42), 'ckit-mg-abcd1234-verify-42');
    assert.equal(scope.unitName(undefined, 'Type Check!', 7), 'ckit-mg-adhoc-type-check-7');
    const text = scope.describe({
      reserve: 3072,
      label: 'verify',
      session: 'abcd1234',
      runner: 42,
      repo: 'my console',
    });
    assert.deepEqual(scope.parseDescription(text), {
      reserve: '3072',
      label: 'verify',
      session: 'abcd1234',
      runner: '42',
      repo: 'my_console',
    });
  });

  test('orphanProcesses keeps reparented headless Chrome and esbuild services, reviews runners', () => {
    const row = (pid, ppid, args) => ({ pid, ppid, uid: 1, rssMB: 1, args });
    const rows = [
      row(100, 1, '/usr/lib/systemd/systemd --user'),
      row(200, 100, '/opt/google/chrome/chrome --headless=new --remote-debugging-port=0'),
      row(201, 200, '/opt/google/chrome/chrome --type=renderer --headless'),
      row(300, 1, 'node_modules/.pnpm/esbuild/bin/esbuild --service=0.25.0 --ping'),
      row(400, 1, 'node node_modules/@angular/cli/bin/ng.js serve'),
      row(401, 1, 'node node_modules/vite/bin/vite.js'),
      row(500, 2062, '/opt/google/chrome/chrome'),
      row(600, 100, 'node hooks/x.mjs'),
    ];
    const found = (platform) =>
      scope
        .orphanProcesses({ rows, unitOf: () => null, platform })
        .map((orphan) => [orphan.pid, orphan.action]);
    assert.deepEqual(found('linux'), [
      [200, 'kill'],
      [300, 'kill'],
      [400, 'review'],
      [401, 'review'],
    ]);
    assert.deepEqual(found('darwin'), [
      [200, 'review'],
      [300, 'review'],
      [400, 'review'],
      [401, 'review'],
    ]);
  });

  test('orphanProcesses kills a process marked with a finished guard unit, keeps a running one', () => {
    const row = (pid, ppid, args) => ({ pid, ppid, uid: 1, rssMB: 1, args });
    const rows = [
      row(700, 1, '/usr/lib/node'),
      row(701, 999, '/opt/google/chrome/chrome'),
      row(702, 999, 'sleep 1'),
    ];
    const units = { 701: 'ckit-mg-s1-chrome-1', 702: 'ckit-mg-s1-tests-2' };
    const active = [{ unit: 'ckit-mg-s1-tests-2.scope' }];
    const unitOf = (pid) => units[pid] ?? null;
    assert.deepEqual(
      scope
        .orphanProcesses({ rows, active, unitOf, alive: () => false })
        .map((orphan) => [orphan.pid, orphan.action]),
      [[701, 'kill']],
    );
  });

  test('orphanProcesses leaves a scoped job alone when only its runner shows it is on', () => {
    const row = (pid, ppid, args) => ({ pid, ppid, uid: 1, rssMB: 1, args });
    const rows = [row(710, 1, '/opt/google/chrome/chrome'), row(711, 1, 'sleep 1')];
    const units = { 710: 'ckit-mg-s1-chrome-4242', 711: 'ckit-mg-s1-tests-4343' };
    const unitOf = (pid) => units[pid] ?? null;
    assert.deepEqual(
      scope
        .orphanProcesses({ rows, active: [], unitOf, alive: (pid) => pid === 4242 })
        .map((orphan) => [orphan.pid, orphan.action]),
      [[711, 'kill']],
    );
  });

  test('orphanProcesses leaves a job alone while the runner without a scope is alive', () => {
    const row = (pid, ppid, args) => ({ pid, ppid, uid: 1, rssMB: 1, args });
    const rows = [row(800, 4242, 'node server.js'), row(801, 1, 'node worker.js')];
    const units = { 800: 'plain-4242', 801: 'plain-4343' };
    assert.deepEqual(
      scope
        .orphanProcesses({
          rows,
          unitOf: (pid) => units[pid] ?? null,
          alive: (pid) => pid === 4242,
        })
        .map((orphan) => [orphan.pid, orphan.action]),
      [[801, 'kill']],
    );
  });

  test('a runner tree is what the runner started, and only while that pid is still the runner', () => {
    const row = (pid, ppid, args) => ({ pid, ppid, uid: 1, rssMB: 1, args });
    const rows = [
      row(900, 1, 'node /opt/ckit/bin/ckit guard run --label chrome -- google-chrome --headless'),
      row(901, 900, '/opt/google/chrome/chrome --headless=new'),
      row(902, 901, '/opt/google/chrome/chrome --type=renderer'),
      row(903, 1, 'node other.js'),
      row(910, 1, 'node server.js'),
      row(911, 910, 'node worker.js'),
    ];
    assert.deepEqual(scope.descendants(900, rows), [901, 902]);
    assert.deepEqual(scope.descendants(903, rows), []);
    assert.deepEqual(scope.runnerTree({ runner: 900 }, rows), [901, 902]);
    assert.deepEqual(
      scope.runnerTree({ runner: 900, born: '77' }, rows, () => '77'),
      [901, 902],
    );
    assert.deepEqual(
      scope.runnerTree({ runner: 900, born: '77' }, rows, () => '78'),
      [],
    );
    assert.deepEqual(scope.runnerTree({ runner: 910 }, rows), []);
    assert.deepEqual(scope.runnerTree({ runner: 0 }, rows), []);
    assert.deepEqual(scope.runnerTree({}, rows), []);
  });

  test('a browser outside the scope is found by the profile it shares with the job', () => {
    const row = (pid, args) => ({ pid, ppid: 1, uid: 1, rssMB: 1, args });
    const profiles = {
      930: '/tmp/job profile',
      931: '/tmp/job profile',
      940: '/tmp/job',
      950: null,
    };
    const rows = [
      row(930, 'chrome --type=renderer --user-data-dir=/tmp/job profile'),
      row(931, 'chrome --headless=new --user-data-dir=/tmp/job profile'),
      row(940, 'chrome --headless=new --user-data-dir=/tmp/job'),
      row(950, 'chrome --user-data-dir=gone'),
      row(960, 'chrome --headless=new'),
    ];
    const sharers = (members) => scope.profileSharers(members, rows, (pid) => profiles[pid]);
    assert.deepEqual(sharers([930]), [931]);
    assert.deepEqual(sharers([930, 931]), []);
    assert.deepEqual(sharers([960]), []);
    assert.deepEqual(sharers([950]), []);
    assert.deepEqual(sharers([]), []);
  });

  test('orphanProcesses never lists a guard runner, whatever its job is called', () => {
    const row = (pid, ppid, args) => ({ pid, ppid, uid: 1, rssMB: 1, args });
    const rows = [
      row(100, 1, '/usr/lib/systemd/systemd --user'),
      row(920, 100, 'node /opt/ckit/bin/ckit guard run --label serve -- npx next dev --webpack'),
      row(921, 100, 'node node_modules/.bin/next dev --webpack'),
    ];
    assert.deepEqual(
      scope.orphanProcesses({ rows, unitOf: () => null }).map((orphan) => orphan.pid),
      [921],
    );
  });

  test('psRows reads the process table of this machine', () => {
    const self = scope.psRows().find((row) => row.pid === process.pid);
    assert.ok(self, 'the test process is listed');
    assert.equal(self.ppid, process.ppid);
    assert.ok(self.rssMB > 0);
    assert.match(self.args, /node/);
  });

  // The shell's child ends at once; the shell has become `sleep` by then and never reaps it.
  async function unreaped() {
    const parent = spawn('sh', ['-c', 'sleep 0 & exec sleep 20'], { stdio: 'ignore' });
    const ended = () => scope.psRows().find((row) => row.ppid === parent.pid);
    while (!ended()) await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { parent, zombie: ended().pid };
  }

  test('tells a process that has ended but was not reaped from a running one', async () => {
    const { parent, zombie } = await unreaped();
    assert.equal(scope.isAlive(zombie), false);
    assert.deepEqual(scope.living([parent.pid, zombie, 99999999]), [parent.pid]);
    assert.equal(scope.killProcesses([parent.pid, -parent.pid]), 2);
    assert.equal(scope.isAlive(parent.pid), false);
    await new Promise((resolve) => parent.on('exit', resolve));
  });

  test('a process that is reaped while it is looked at is not alive', async (t) => {
    const { parent, zombie } = await unreaped();
    const exited = new Promise((resolve) => parent.on('exit', resolve));
    const kill = process.kill.bind(process);
    const answers = (pid) => {
      try {
        return kill(pid, 0);
      } catch {
        return false;
      }
    };
    // Once the first look has found it, its parent goes and the init of the system reaps it.
    const look = (pid, name) => {
      kill(pid, name);
      kill(parent.pid, 'SIGKILL');
      for (const end = Date.now() + 5000; answers(pid) && Date.now() < end;) scope.sleepSync(10);
      return true;
    };
    t.mock.method(process, 'kill', look, { times: 1 });
    assert.equal(scope.isAlive(zombie), false);
    await exited;
  });

  test('reads when a process started, the same on every call', () => {
    const started = scope.startTicks(process.pid);
    assert.ok(started, 'the test process has a start time');
    assert.equal(scope.startTicks(process.pid), started);
    assert.notEqual(scope.startTicks(process.ppid), null);
    assert.equal(scope.startTicks(99999999), null);
  });

  test('a runner that is told to end is waited for', async () => {
    const quick = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    const deaf = spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); console.log(1); setInterval(() => {}, 1000)"],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise((resolve) => deaf.stdout.once('data', resolve));
    assert.deepEqual(scope.endRunners([quick.pid, deaf.pid], 500), [quick.pid]);
    deaf.kill('SIGKILL');
    await new Promise((resolve) => deaf.on('exit', resolve));
  });

  const needsProc = hasProc() ? false : 'unit markers are read from /proc';
  test(
    'escapedProcesses finds a job process by its unit marker and killProcesses ends it',
    { skip: needsProc },
    async () => {
      const child = spawn('sleep', ['30'], {
        env: { ...process.env, CLAUDE_KIT_GUARD_UNIT: 'ckit-mg-test-unit' },
        stdio: 'ignore',
      });
      await new Promise((resolve) => child.on('spawn', resolve));
      assert.equal(scope.guardUnitOf(child.pid), 'ckit-mg-test-unit');
      assert.ok(scope.escapedProcesses('ckit-mg-test-unit.scope').includes(child.pid));
      assert.equal(scope.killProcesses([child.pid]), 1);
      assert.equal(scope.isAlive(child.pid), false);
      await new Promise((resolve) => child.on('exit', resolve));
      assert.ok(!scope.escapedProcesses('ckit-mg-test-unit').includes(child.pid));
    },
  );

  test(
    'a process of a job started inside another job is found for either job',
    { skip: needsProc },
    async () => {
      const line = 'ckit-mg-test-outer,ckit-mg-test-mid,ckit-mg-test-inner';
      const child = spawn('sleep', ['30'], {
        env: {
          ...process.env,
          CLAUDE_KIT_GUARD_UNIT: 'ckit-mg-test-inner',
          CLAUDE_KIT_GUARD_CHAIN: line,
        },
        stdio: 'ignore',
      });
      await new Promise((resolve) => child.on('spawn', resolve));
      try {
        assert.equal(scope.guardUnitOf(child.pid), 'ckit-mg-test-inner');
        for (const unit of line.split(','))
          assert.ok(scope.escapedProcesses(`${unit}.scope`).includes(child.pid), unit);
        // A job is named whole: one whose name only begins like it is another job.
        assert.ok(!scope.escapedProcesses('ckit-mg-test-out').includes(child.pid));
        assert.ok(!scope.escapedProcesses('ckit-mg-test-inner-2').includes(child.pid));
      } finally {
        child.kill('SIGKILL');
        await new Promise((resolve) => child.on('exit', resolve));
      }
    },
  );

  test('isAvailable is off when disabled', () => assert.equal(scope.isAvailable(), false));
});

describe('guard run', () => {
  test('lowers priority only with the tools the machine has', () => {
    const job = ['node', 'job.mjs'];
    const having =
      (...tools) =>
      (name) =>
        tools.includes(name);
    assert.deepEqual(guard.lowPriority(job, having('nice', 'ionice')), [
      ...['nice', '-n', '10'],
      ...['ionice', '-c', '2', '-n', '7'],
      ...job,
    ]);
    assert.deepEqual(guard.lowPriority(job, having('nice')), ['nice', '-n', '10', ...job]);
    assert.deepEqual(guard.lowPriority(job, having('ionice')), [
      ...['ionice', '-c', '2', '-n', '7'],
      ...job,
    ]);
    assert.deepEqual(guard.lowPriority(job, having()), job);
    // The job, not the desktop, is what the kernel takes first if it ever has to kill for memory.
    assert.deepEqual(guard.lowPriority(job, having('nice', 'choom')), [
      ...['nice', '-n', '10'],
      ...['choom', '-n', '800', '--'],
      ...job,
    ]);
  });

  test('names the programs that hold the most memory', () => {
    const row = (rssMB, args) => ({ pid: 1, ppid: 1, uid: 1, rssMB, args });
    const rows = [
      row(900, '/opt/google/chrome/chrome --type=renderer'),
      row(700, '/opt/google/chrome/chrome'),
      row(1200, 'node server.js'),
      row(5, 'sleep 30'),
      row(300, '/usr/share/code/code --unity-launch'),
    ];
    assert.equal(guard.consumers(rows, 3), 'chrome 1.6G, node 1.2G, code 300M');
    const app = '/Applications/Google Chrome.app/Contents';
    const helper = `${app}/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)`;
    const mac = [
      row(400, `${app}/MacOS/Google Chrome --headless=new`),
      row(300, `${helper} --type=renderer`),
      row(500, 'node server.js'),
    ];
    assert.equal(guard.consumers(mac, 3), 'Google Chrome 700M, node 500M');
  });

  const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
  const configFile = (name, memoryGuard) => {
    const file = path.join(state, name);
    fs.writeFileSync(file, JSON.stringify({ memoryGuard }));
    return file;
  };
  // The numbers alone decide on the machine these tests describe. On one that gives a verdict
  // of its own (macOS) a job that is alone starts whatever the numbers say.
  const meminfo = path.join(state, 'machine.meminfo');
  fs.writeFileSync(meminfo, 'MemTotal: 16384000 kB\nMemAvailable: 8192000 kB\n');
  const envFor = (config, session) => ({
    ...process.env,
    CLAUDE_KIT_ROOT: state,
    CLAUDE_KIT_CONFIG_DIR: path.join(state, 'config'),
    CLAUDE_KIT_CONFIG: config,
    CLAUDE_KIT_MEMINFO: meminfo,
    CLAUDE_KIT_PRESSURE: '',
    ...(session ? { CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: session } : {}),
  });
  const ckitAs = (session, config, ...args) => {
    const startedAt = Date.now();
    const run = spawnSync(process.execPath, [bin, 'guard', ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      env: envFor(config, session),
    });
    return { ...run, seconds: (Date.now() - startedAt) / 1000 };
  };
  const ckit = (config, ...args) => ckitAs(null, config, ...args);
  const never = ['run', '--label', 'tests', '--reserve', '99999999', '--cap', '99999999'];

  test('gives up early when no running job could give the memory back', () => {
    const config = configFile('hopeless.json', { hopelessWaitSeconds: 1, swapCredit: 0 });
    const run = ckit(config, ...never, '--wait', '40', '--', process.execPath, '-e', '0');
    assert.equal(run.status, 75);
    assert.match(run.stderr, /gave up after \d+s: needs .*no running job will give that much back/);
    assert.match(run.stderr, /Largest users of memory: [^,]+? [\d.]+[MG]/);
    assert.ok(run.seconds < 20, `took ${run.seconds}s`);
  });

  test('waits no longer than --wait when giving up early is switched off', () => {
    const config = configFile('patient.json', { hopelessWaitSeconds: 0, swapCredit: 0 });
    const run = ckit(config, ...never, '--wait', '1', '--', process.execPath, '-e', '0');
    assert.equal(run.status, 75);
    assert.match(run.stderr, /gave up after 1s waiting for memory/);
    assert.ok(run.seconds < 20, `took ${run.seconds}s`);
  });

  test(
    'stops a job that listens on a port nobody connects to',
    { skip: canSeeSockets() ? false : 'needs /proc or lsof' },
    () => {
      const config = configFile('idle.json', { floorMB: 0 });
      const server =
        "require('node:http').createServer((q, s) => s.end('ok')).listen(0, '127.0.0.1')";
      const run = ckit(
        config,
        ...['run', '--label', 'serve', '--reserve', '1', '--wait', '30', '--idle', '2'],
        ...['--', process.execPath, '-e', server],
      );
      assert.match(run.stdout, /serve was not used for 2s \(nothing connected to port \d+\)/);
      assert.match(run.stdout, /memory-guard: serve exit 143 /);
      assert.equal(run.status, 143);
      assert.ok(run.seconds < 40, `took ${run.seconds}s`);
    },
  );

  test('without a scope a killed job is not said to have exceeded a cap', () => {
    const config = configFile('killed.json', { floorMB: 0 });
    const run = ckit(
      config,
      ...['run', '--label', 'tests', '--reserve', '1', '--cap', '64', '--wait', '30'],
      ...['--', 'sh', '-c', 'kill -KILL $$'],
    );
    assert.match(run.stdout, /memory-guard: tests exit 137 /);
    assert.doesNotMatch(run.stdout, /exceeded its cap/);
    assert.equal(run.status, 137);
  });

  test('without a scope a killed build is not run again: nothing capped it', () => {
    const config = configFile('killed-build.json', { floorMB: 0 });
    const run = ckit(
      config,
      ...['run', '--label', 'build', '--reserve', '1', '--wait', '30'],
      ...['--', 'sh', '-c', 'kill -KILL $$'],
    );
    assert.equal(run.stdout.match(/memory-guard: build started /g)?.length, 1, run.stdout);
    assert.match(run.stdout, /memory-guard: build exit 137 /);
    assert.doesNotMatch(run.stdout, /runs once more|exceeded its cap/);
    assert.equal(run.status, 137);
  });

  test('without systemd a job is found by the note its runner left', async () => {
    const config = configFile('notes.json', {
      floorMB: 0,
      hopelessWaitSeconds: 0,
      swapCredit: 0,
    });
    const [mine, theirs] = ['aaaaaaaa-1111-2222', 'bbbbbbbb-1111-2222'];
    const forever = [process.execPath, '-e', 'setInterval(() => {}, 1000)'];
    const job = spawn(
      process.execPath,
      [bin, 'guard', 'run', '--label', 'chrome', '--reserve', '1', '--', ...forever],
      { env: envFor(config, mine), stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const exited = new Promise((resolve) => job.on('exit', resolve));
    await new Promise((resolve) =>
      job.stdout.on('data', (chunk) => /chrome started/.test(chunk) && resolve()),
    );
    assert.match(ckitAs(theirs, config, 'status').stdout, /running 1: chrome by session aaaaaaaa/);
    const queued = ckitAs(
      theirs,
      config,
      ...never,
      '--wait',
      '1',
      '--',
      process.execPath,
      '-e',
      '0',
    );
    assert.match(queued.stderr, /waiting for memory \(.*\); running: chrome by session aaaaaaaa/);
    const other = ckitAs(theirs, config, 'release', '--label', 'chrome');
    assert.match(other.stdout, /scopes stopped 0 /);
    assert.equal(scope.isAlive(job.pid), true);
    const own = ckitAs(mine, config, 'release', '--label', 'chrome');
    assert.match(own.stdout, /scopes stopped 1 \(1 process\(es\)\)/);
    assert.ok(own.seconds < 8, `took ${own.seconds}s`);
    assert.equal(await exited, 143);
    assert.deepEqual(fs.readdirSync(path.join(state, 'jobs')), []);
  });
});
