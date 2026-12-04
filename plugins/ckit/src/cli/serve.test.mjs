// Run: node --test src/cli/serve.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-serve-')));
const state = path.join(base, 'state');
process.env.CLAUDE_KIT_STATE_DIR = state;
process.env.CLAUDE_KIT_NO_SYSTEMD = '1';
const serve = await import('../lib/serve.mjs');
const { canSeeSockets } = await import('../lib/net.mjs');
const { isAlive } = await import('../lib/scope.mjs');

const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
const config = path.join(base, 'config.json');
fs.writeFileSync(config, JSON.stringify({ memoryGuard: { floorMB: 0 } }));
const SERVER = [
  "const http = require('node:http');",
  "const port = Number(process.argv[process.argv.indexOf('--port') + 1]);",
  "const seen = ['CLAUDE_KIT_GUARD_UNIT', 'CLAUDE_CODE_SESSION_ID', 'NODE_OPTIONS', 'DEMO_TOKEN'];",
  'const body = () => JSON.stringify({ cwd: process.cwd(), env: seen.map((key) => process.env[key] ?? null) });',
  "http.createServer((request, response) => response.end(body())).listen(port, '127.0.0.1');",
].join('\n');
// A ps that answers the first question about a process's state only after that process has
// ended: what a slow ps on a busy machine does to a runner whose job exits at once.
const SLOW_PS = [
  '#!/bin/sh',
  'PATH=$CKIT_TEST_PS_PATH',
  'case "$*" in',
  '  *stat=*)',
  '    if mkdir "$CKIT_TEST_PS_ONCE" 2>/dev/null; then',
  '      pid=${*##* }',
  '      tries=0',
  '      while [ "$tries" -lt 200 ]; do',
  '        state=$(ps -o stat= -p "$pid" | tr -d " ")',
  '        case "$state" in "" | Z*) break ;; esac',
  '        tries=$((tries + 1))',
  '        sleep 0.05',
  '      done',
  '    fi',
  '    ;;',
  'esac',
  'exec ps "$@"',
  '',
].join('\n');

function project(name, scripts) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, scripts }));
  fs.writeFileSync(path.join(dir, 'server.js'), SERVER);
  // The same server under a name ckit knows, so that it counts as one kind of dev server.
  fs.writeFileSync(path.join(dir, 'vite'), SERVER);
  return dir;
}

const environment = (extra = {}) => ({
  ...process.env,
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'config'),
  CLAUDE_KIT_CONFIG: config,
  CLAUDE_CODE_SESSION_ID: 'aaaaaaaa-1111-2222-3333-444444444444',
  ...extra,
});

function ckit(cwd, args, extra) {
  const run = spawnSync(process.execPath, [bin, 'serve', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 90_000,
    env: environment(extra),
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
}

function ckitAsync(cwd, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, 'serve', ...args], { cwd, env: environment() });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.on('exit', (code) => resolve({ code, out }));
  });
}

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const fetchJson = (port) =>
  new Promise((resolve, reject) => {
    http
      .get(`http://127.0.0.1:${port}/`, (response) => {
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => resolve(JSON.parse(body)));
      })
      .on('error', reject);
  });

const start = (port, script = 'vite') => [
  ...['ensure', '--reserve', '1', '--', process.execPath, script, '--port', port],
];

function stopAll() {
  const records = serve.readRecords();
  for (const record of records) {
    try {
      process.kill(record.runner, 'SIGTERM');
    } catch {
      continue;
    }
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && records.some((record) => isAlive(record.runner)))
    spawnSync('sleep', ['0.1']);
  serve.readRecords();
}

after(() => {
  stopAll();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('serve requests', () => {
  const dir = project('app', { dev: 'next dev --webpack -p 3100', start: 'node server.js' });

  test('a server belongs to the directory it runs in', () => {
    const place = serve.placeOf(dir);
    assert.deepEqual(place, { top: dir, pkg: dir });
    assert.equal(serve.samePlace(place, serve.placeOf(dir)), true);
    assert.equal(serve.samePlace(place, serve.placeOf(base)), false);
    assert.equal(serve.samePlace(null, place), false);
    assert.equal(serve.placeLabel(place), 'app');
    assert.equal(serve.placeLabel({ top: base, pkg: dir }), 'app');
  });

  test('reads directory, program and port from the command', () => {
    const direct = serve.describeRequest({ cwd: dir, argv: ['npx', 'next', 'dev', '-p', '3100'] });
    assert.deepEqual(
      [direct.place.pkg, direct.program, direct.name, direct.port],
      [dir, 'next dev', 'next dev', 3100],
    );
    const shell = serve.describeRequest({
      cwd: base,
      shell: "cd app && export TOKEN='a b' && PORT=4000 npx vite --host",
    });
    assert.deepEqual([shell.place.pkg, shell.program, shell.port], [dir, 'vite', 4000]);
    const script = serve.describeRequest({ cwd: dir, argv: ['pnpm', 'dev'] });
    assert.deepEqual([script.program, script.port], ['next dev', 3100]);
    const asked = serve.describeRequest({ cwd: dir, argv: ['pnpm', 'dev'], port: 3200 });
    assert.equal(asked.port, 3200);
    const plain = serve.describeRequest({ cwd: dir, argv: ['npm', 'run', 'start'] });
    assert.match(plain.program, /^command [0-9a-f]{16}$/);
    assert.deepEqual([plain.name, plain.port], ['npm', null]);
  });

  test('names one kind of server one way', () => {
    const program = serve.programOf;
    assert.equal(program('ng s --port 4201'), 'ng serve');
    assert.equal(program('node node_modules/@angular/cli/bin/ng.js serve'), 'ng serve');
    assert.equal(program('next'), 'next dev');
    assert.equal(program('next start -p 3000'), 'next start');
    assert.equal(program('vite dev'), 'vite');
    assert.equal(program('vite preview'), 'vite preview');
    assert.equal(program('start-storybook -p 6006'), 'storybook');
    assert.equal(program('storybook dev'), 'storybook');
    assert.equal(program('npx vite-node script.ts'), null);
    assert.equal(program('node server.js'), null);
  });

  test('the runner does not inherit the session or the guard job it was started from', () => {
    const env = serve.runnerEnv({
      PATH: '/bin',
      CLAUDE_KIT_GUARD_UNIT: 'ckit-mg-x',
      CLAUDE_KIT_GUARD_LABEL: 'tests',
      CLAUDE_CODE_SESSION_ID: 'abc',
      NODE_OPTIONS: '--enable-source-maps --max-old-space-size=1792',
    });
    assert.deepEqual(env, { PATH: '/bin', NODE_OPTIONS: '--enable-source-maps' });
    const own = { NODE_OPTIONS: '--max-old-space-size=8192' };
    assert.deepEqual(serve.runnerEnv(own), own);
    assert.deepEqual(
      serve.runnerEnv({ CLAUDE_KIT_GUARD_UNIT: 'u', NODE_OPTIONS: '--max-old-space-size=9' }),
      {},
    );
  });

  test('keeps a record only while its runner is that same process', () => {
    const record = { id: 'r1', top: dir, pkg: dir, program: 'vite', runner: 4242, born: '77' };
    serve.writeRecord(record);
    serve.touchUse('r1', 'aaaaaaaa');
    serve.touchUse('r1', 'bbbbbbbb');
    const live = { alive: () => true, ticks: () => '77' };
    assert.deepEqual(serve.readRecords(live), [record]);
    assert.deepEqual(serve.otherUsers('r1', 'aaaaaaaa', 60), ['bbbbbbbb']);
    assert.deepEqual(serve.otherUsers('r1', 'aaaaaaaa', 60, Date.now() + 120_000), []);
    assert.equal(fs.statSync(path.join(state, 'serve', 'r1.json')).mode & 0o777, 0o600);
    assert.deepEqual(serve.readRecords({ alive: () => true, ticks: () => '78' }), []);
    assert.equal(fs.existsSync(path.join(state, 'serve', 'r1.json')), false);
    assert.deepEqual(serve.readUse('r1'), {});
  });

  test('one ensure at a time per directory, and a dead holder does not block', async () => {
    const place = serve.placeOf(dir);
    const order = [];
    const first = serve.withLock(place, 5, async () => {
      order.push('first in');
      await new Promise((resolve) => setTimeout(resolve, 300));
      order.push('first out');
      return 1;
    });
    const second = serve.withLock(place, 5, () => order.push('second') && 2);
    assert.deepEqual(await Promise.all([first, second]), [1, 2]);
    assert.deepEqual(order, ['first in', 'first out', 'second']);
    const held = serve.withLock(place, 5, () => new Promise((resolve) => setTimeout(resolve, 600)));
    assert.equal(await serve.withLock(place, 0.2, () => 'ran'), null);
    await held;
    const locks = () =>
      fs.readdirSync(path.join(state, 'serve')).filter((name) => name.endsWith('.lock'));
    assert.deepEqual(locks(), []);
    const holder = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { placeOf, withLock } from ${JSON.stringify(new URL('../lib/serve.mjs', import.meta.url).href)};
         await withLock(placeOf(${JSON.stringify(dir)}), 5, () => new Promise(() => setInterval(() => {}, 1000)));`,
      ],
      { stdio: 'ignore' },
    );
    while (!locks().length) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await serve.withLock(place, 0.3, () => 'ran'), null);
    holder.kill('SIGKILL');
    await new Promise((resolve) => holder.on('exit', resolve));
    assert.equal(await serve.withLock(place, 2, () => 'ran'), 'ran');
  });
});

describe('ckit serve', { skip: canSeeSockets() ? false : 'needs /proc or lsof' }, () => {
  const one = project('one');
  const two = project('two');
  afterEach(stopAll);

  test('asks for a command', () => {
    assert.equal(ckit(one, ['ensure']).code, 2);
    assert.equal(ckit(one, ['bogus']).code, 2);
    const background = ckit(one, ['ensure', '--shell', 'node server.js --port 1 &']);
    assert.equal(background.code, 2);
    assert.match(background.err, /leave out the trailing "&"/);
    assert.match(ckit(one, ['status']).out, /no dev server started by ckit serve/);
  });

  test('starts once, is reused in its directory and refused from another', async () => {
    // macOS hands out ports in sequence: port + 1 is the next one a test running beside this gets.
    const [port, spare] = [await freePort(), await freePort()];
    const first = ckit(one, start(port));
    assert.equal(first.code, 0, first.err);
    assert.match(first.out, new RegExp(`serve: started http://localhost:${port} · vite · one`));
    assert.equal((await fetchJson(port)).cwd, one);

    const again = ckit(one, start(port));
    assert.match(again.out, new RegExp(`serve: reusing http://localhost:${port} · vite · one`));
    const moved = ckit(one, start(spare));
    assert.equal(moved.code, 0, moved.err);
    assert.match(moved.out, new RegExp(`serve: reusing http://localhost:${port} `));
    assert.match(moved.out, new RegExp(`asked for port ${spare}`));
    assert.equal(serve.readRecords().length, 1);

    const other = ckit(two, start(port));
    assert.equal(other.code, 4);
    assert.match(other.err, new RegExp(`port ${port} is taken by a server of another directory`));
    assert.match(other.err, /this directory has no server yet; port \d+ is free/);

    assert.match(ckit(two, ['status']).out, /one \(another directory\).*asked for by aaaaaaaa/);
    assert.equal(ckit(two, ['stop']).code, 1);
    const foreign = ckit(two, ['stop', '--port', port]);
    assert.equal(foreign.code, 1);
    assert.match(foreign.err, /belongs to another directory/);
    const taken = ckit(one, ['stop'], { CLAUDE_CODE_SESSION_ID: 'bbbbbbbb-1111-2222' });
    assert.equal(taken.code, 1);
    assert.match(taken.err, /asked for by other sessions \(aaaaaaaa\)/);

    assert.match(ckit(one, ['log']).out, /memory-guard: serve started/);
    const stopped = ckit(one, ['stop']);
    assert.equal(stopped.code, 0, stopped.err);
    assert.match(stopped.out, new RegExp(`serve: stopped http://localhost:${port} \\(vite\\)`));
    await assert.rejects(fetchJson(port));
    assert.deepEqual(serve.readRecords(), []);
  });

  test('the other directory is told where its own server is', async () => {
    const [mine, theirs] = [await freePort(), await freePort()];
    assert.equal(ckit(one, start(theirs)).code, 0);
    assert.equal(ckit(two, start(mine)).code, 0);
    const wrong = ckit(two, start(theirs));
    assert.equal(wrong.code, 4);
    assert.match(
      wrong.err,
      new RegExp(`this directory's server is http://localhost:${mine} \\(vite\\)`),
    );
  });

  test('a program ckit does not know is shared only by the very same command', async () => {
    const [first, second] = [await freePort(), await freePort()];
    assert.match(ckit(one, start(first, 'server.js')).out, /serve: started .* · node · one/);
    assert.match(ckit(one, start(first, 'server.js')).out, /serve: reusing/);
    assert.match(ckit(one, start(second, 'server.js')).out, /serve: started/);
    assert.equal(serve.readRecords().length, 2);
    assert.equal(ckit(one, ['stop']).code, 0);
    assert.deepEqual(serve.readRecords(), []);
  });

  test('two sessions asking at once get one server', async () => {
    const port = await freePort();
    const results = await Promise.all([ckitAsync(two, start(port)), ckitAsync(two, start(port))]);
    assert.deepEqual(
      results.map((result) => result.code),
      [0, 0],
    );
    const lines = results.map((result) => /serve: (started|reusing)/.exec(result.out)?.[1]).sort();
    assert.deepEqual(lines, ['reusing', 'started']);
    assert.equal(serve.readRecords().length, 1);
  });

  test('a server started from inside a guard job is not part of it, and keeps no command', async () => {
    const port = await freePort();
    const shell = `cd one && export DEMO_TOKEN=hunter2 && ${process.execPath} server.js --port ${port}`;
    const nested = ckit(base, ['ensure', '--reserve', '1', '--shell', shell], {
      CLAUDE_KIT_GUARD_UNIT: 'ckit-mg-outer-job',
      NODE_OPTIONS: '--max-old-space-size=512',
    });
    assert.equal(nested.code, 0, nested.err);
    assert.match(nested.out, new RegExp(`serve: started http://localhost:${port} · node · one`));
    const { cwd, env } = await fetchJson(port);
    assert.equal(cwd, one);
    assert.match(env[0], /^plain-\d+$/);
    assert.equal(env[1], null);
    assert.doesNotMatch(env[2] ?? '', /max-old-space-size=512/);
    assert.equal(env[3], 'hunter2');
    const files = fs
      .readdirSync(path.join(state, 'serve'))
      .filter((name) => name.endsWith('.json'));
    assert.equal(files.length, 1);
    assert.doesNotMatch(fs.readFileSync(path.join(state, 'serve', files[0]), 'utf8'), /hunter2/);
  });

  test('reports a command that never listens', () => {
    const run = ckit(one, [
      'ensure',
      '--reserve',
      '1',
      '--',
      process.execPath,
      '-e',
      'process.exit(3)',
    ]);
    assert.equal(run.code, 3);
    assert.match(run.err, /serve: node did not start/);
    assert.deepEqual(serve.readRecords(), []);
  });

  test('reports the exit code of a job whose runner ended before it was looked at', () => {
    const shims = path.join(base, 'slow-ps');
    fs.mkdirSync(shims);
    fs.writeFileSync(path.join(shims, 'ps'), SLOW_PS, { mode: 0o755 });
    const asked = path.join(shims, 'asked');
    const command = ['ensure', '--reserve', '1', '--', process.execPath, '-e', 'process.exit(3)'];
    const run = ckit(one, command, {
      CLAUDE_KIT_NO_PROCFS: '1',
      PATH: `${shims}${path.delimiter}${process.env.PATH}`,
      CKIT_TEST_PS_PATH: process.env.PATH,
      CKIT_TEST_PS_ONCE: asked,
    });
    assert.equal(run.code, 3, run.err);
    // Without this the test would keep passing on the day ensure stops asking ps.
    assert.equal(fs.existsSync(asked), true);
    assert.deepEqual(serve.readRecords(), []);
  });
});
