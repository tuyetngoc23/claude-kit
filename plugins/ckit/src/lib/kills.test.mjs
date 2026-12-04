// Run: node --test src/lib/kills.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-kills-'));
process.env.CLAUDE_KIT_STATE_DIR = state;
const { sharedKill } = await import('./kills.mjs');
after(() => fs.rmSync(state, { recursive: true, force: true }));

const OWN = 'aaaaaaaa';
const scope = (name) => `0::/user.slice/user-1000.slice/app.slice/${name}.scope\n`;
// A small machine: one shared server, one job of this session, one of another, one browser that
// left its scope, and a server somebody started in a terminal.
const PROCESSES = {
  100: { ppid: 1, args: 'node /opt/ckit/bin/ckit guard run --label serve --session shared-server' },
  101: {
    ppid: 100,
    args: 'node /app/node_modules/.bin/next dev -p 3100',
    unit: 'ckit-mg-shared-s-serve-100',
  },
  200: { ppid: 1, args: 'node /opt/ckit/bin/ckit guard run --label tests --session aaaaaaaa-1111' },
  201: {
    ppid: 200,
    args: 'node /app/node_modules/.bin/vitest run',
    unit: 'ckit-mg-aaaaaaaa-tests-200',
  },
  300: { ppid: 1, args: 'node /opt/ckit/bin/ckit guard run --label build --session bbbbbbbb-2222' },
  301: {
    ppid: 300,
    args: 'node /app/node_modules/.bin/ng build',
    unit: 'ckit-mg-bbbbbbbb-build-300',
  },
  400: {
    ppid: 1,
    args: 'node /opt/ckit/bin/ckit guard run --label chrome',
    session: 'bbbbbbbb-2222',
  },
  401: {
    ppid: 400,
    args: '/opt/google/chrome/chrome --headless=new',
    unit: 'app-com.google.Chrome-401',
  },
  500: { ppid: 1, args: 'node /srv/web/node_modules/vite/bin/vite.js --port 5173' },
  600: { ppid: 1, args: 'node server.js' },
  700: {
    ppid: 1,
    args: 'node /opt/ckit/bin/ckit guard run --label chrome',
    session: 'aaaaaaaa-1111',
  },
  701: {
    ppid: 700,
    args: '/opt/google/chrome/chrome --headless=new',
    unit: 'app-com.google.Chrome-701',
  },
};
const LISTENERS = { 3100: 101, 5173: 500, 8080: 600, 9222: 701 };

const look = {
  args: (pid) => PROCESSES[pid]?.args ?? '',
  parent: (pid) => PROCESSES[pid]?.ppid ?? 0,
  cgroup: (pid) => (PROCESSES[pid]?.unit ? scope(PROCESSES[pid].unit) : ''),
  session: (pid) => PROCESSES[pid]?.session ?? null,
  listener: (port) => (LISTENERS[port] ? { port, pid: LISTENERS[port] } : null),
  records: () => [{ id: 'r', runner: 100, port: 3100 }],
};
const kind = (command, session8 = OWN) => sharedKill(command, { session8, look })?.kind ?? null;

describe('sharedKill', () => {
  test('a kill by name reaches the servers and browsers of every session', () => {
    assert.equal(kind('pkill -f "next dev"'), 'server');
    assert.equal(kind('pkill -9 -f vite'), 'server');
    assert.equal(kind('pkill next'), 'server');
    assert.equal(kind('pkill -f "node.*next"'), 'server');
    assert.equal(kind('killall -q next-server'), 'server');
    assert.equal(kind("pkill -f 'ng serve'"), 'server');
    assert.equal(kind('sudo pkill -f storybook'), 'server');
    assert.equal(kind('bash -c "pkill -f \'next dev\'"'), 'server');
    assert.equal(kind('pkill -f "chrome --headless"'), 'browser');
    assert.equal(kind('killall chromium'), 'browser');
    assert.equal(kind('killall node'), 'wide');
    assert.equal(kind('pkill -f node'), 'wide');
  });

  test('a name that only looks alike is left alone', () => {
    assert.equal(kind('pkill -f vitest'), null);
    assert.equal(kind('pkill -f chromedriver'), null);
    assert.equal(kind('pkill -f playwright'), null);
    assert.equal(kind('pkill -f "node server.js"'), null);
    assert.equal(kind('pkill -f next.config.js'), null);
    assert.equal(kind('killall -l'), null);
  });

  test('text that is not a command is never a kill', () => {
    assert.equal(kind('echo "pkill -f next dev"'), null);
    assert.equal(kind('grep -rn "pkill -f vite" docs'), null);
    assert.equal(kind("node - <<'EOF'\nconst text = 'pkill -f vite; kill 101';\nEOF"), null);
    assert.equal(kind('git log --grep "kill the next dev server"'), null);
    assert.equal(kind('fuser 3100/tcp'), null);
  });

  test('a pid is checked against the job it works for', () => {
    assert.equal(kind('kill 101'), 'server');
    assert.equal(kind('kill -TERM 100'), 'server');
    assert.equal(kind('kill -9 201'), null);
    assert.equal(kind('kill 200'), null);
    assert.equal(kind('kill 301'), 'job');
    assert.equal(kind('kill 301', 'bbbbbbbb'), null);
    assert.equal(kind('kill -s KILL 300 201'), 'job');
    assert.equal(kind('kill -- -301'), 'job');
    assert.equal(kind('kill 600'), null);
    assert.equal(kind('kill 99999'), null);
    assert.equal(kind('kill %1'), null);
  });

  test('a browser that left its scope still belongs to the session of its runner', () => {
    assert.equal(kind('kill 401'), 'job');
    assert.equal(kind('kill 401', 'bbbbbbbb'), null);
    assert.equal(kind('kill 701'), null);
    assert.equal(kind('kill 701', 'bbbbbbbb'), 'job');
  });

  test('a server started outside ckit is left to whoever started it', () => {
    assert.equal(kind('kill 500'), 'server');
    assert.equal(kind('kill -9 $(lsof -ti:5173)'), 'server');
  });

  test('a kill without a pid hits what the rest of the line picked', () => {
    const cleanup =
      'ps -eo pid,args | grep -E "next dev --webpack -p 3100|chrome --headless=new" | grep -v grep | awk \'{print $1}\' | xargs -r kill -TERM';
    assert.equal(kind(cleanup), 'server');
    assert.equal(
      kind('ps aux | grep "chrome --headless" | awk \'{print $2}\' | xargs kill'),
      'browser',
    );
    assert.equal(kind('kill $(pgrep -f "next dev")'), 'server');
    assert.equal(kind('PID=$(pgrep -f vite); kill -9 $PID'), 'server');
    assert.equal(kind('for p in $(pgrep -f "next dev"); do kill $p; done'), 'server');
    assert.equal(kind('lsof -ti:3100 | xargs kill -9'), 'server');
    assert.equal(kind('kill $(lsof -t -i :3100)'), 'server');
    assert.equal(kind('fuser -k 3100/tcp'), 'server');
    assert.equal(kind('lsof -ti:8080 | xargs kill'), null);
    assert.equal(kind('lsof -ti:9222 | xargs kill'), null);
    assert.equal(kind('lsof -ti:9222 | xargs kill', 'bbbbbbbb'), 'job');
    assert.equal(kind('lsof -ti:4999 | xargs kill'), null);
  });

  test('a variable is followed to the command that set it', () => {
    assert.equal(kind('P=101; kill $P'), 'server');
    assert.equal(kind('RUNNER=200; kill -9 "$RUNNER"; pgrep -f "chrome --headless" | wc -l'), null);
    assert.equal(kind('RUNNER=300; kill -9 ${RUNNER}'), 'job');
    assert.equal(kind('PIDS=$(pgrep -f "next dev"); echo $PIDS | xargs kill'), 'server');
    assert.equal(kind('PIDS=$(pgrep -f vitest); echo $PIDS | xargs kill; pgrep -f vite'), null);
    assert.equal(kind('pgrep -f vite | while read p; do kill "$p"; done'), 'server');
    assert.equal(kind('kill $(cat .server.pid)'), null);
    assert.equal(kind('kill $! 2>/dev/null; pgrep -f "next dev"'), null);
  });

  test('what the line does besides the kill does not decide it', () => {
    assert.equal(kind('curl -s http://localhost:3100/ && kill $CHROME_PID'), null);
    assert.equal(kind('ckit serve ensure -- npx next dev -p 3100; kill $OLD'), null);
    assert.equal(kind('kill $PID; rm -rf .next/cache'), null);
    assert.equal(kind('pkill -f playwright; cat vite.config.ts'), null);
    assert.equal(kind('kill 201 && npx next lint'), null);
    assert.equal(kind('pgrep -f "next dev"; cat pids.txt | xargs kill'), null);
    assert.equal(kind('ps aux | grep vite | wc -l; kill 201'), null);
  });
});
