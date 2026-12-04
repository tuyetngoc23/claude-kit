// Run: node --test src/lib/cache-procs.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';
import {
  blindSpot,
  chromeLike,
  claudeLike,
  envOf,
  mentions,
  processRows,
  programOf,
  refsUnder,
  sameStart,
  snapshot,
  stillRuns,
  usersOf,
} from './cache-procs.mjs';
import { hasProc } from './procfs.mjs';
import { startTicks } from './scope.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-cache-procs-')));
const children = [];
const endChildren = () => children.splice(0).forEach((child) => child.kill());
afterEach(endChildren);
after(() => fs.rmSync(base, { recursive: true, force: true }));

const PS = [
  '      1       0     0 Thu Dec  3 01:26:35 2026 /sbin/init splash',
  '   4677    3804  1000 Wed Dec  2 08:40:02 2026 claude --resume',
  '  41234       1  1000 Thu Dec  3 10:24:11 2026 /opt/google/chrome/chrome --headless --user-data-dir=/srv/u/.config/google-chrome-headless/scoped_dirAb12Cd',
  '  41300       1     0 Thu Dec 13 10:24:11 2026 [kworker/0:1]',
  'not a row',
].join('\n');

describe('processRows', () => {
  test('reads pid, parent, user, start and arguments of every row', () => {
    const rows = processRows(() => PS);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows[0], {
      pid: 1,
      ppid: 0,
      uid: 0,
      start: Date.UTC(2026, 11, 3, 1, 26, 35),
      args: '/sbin/init splash',
    });
    assert.equal(rows[1].start, Date.UTC(2026, 11, 2, 8, 40, 2));
    assert.match(rows[2].args, /scoped_dirAb12Cd$/);
    assert.equal(rows[3].start, Date.UTC(2026, 11, 13, 10, 24, 11));
  });

  test('no answer from ps is not an empty machine', () => {
    assert.equal(
      processRows(() => null),
      null,
    );
    assert.deepEqual(
      processRows(() => ''),
      [],
    );
  });

  test('the real list shows this process with a start in the past', () => {
    const me = processRows().find((row) => row.pid === process.pid);
    assert.ok(me, 'own process is listed');
    assert.equal(me.ppid, process.ppid);
    assert.ok(me.start <= Date.now() && me.start > Date.now() - 3_600_000);
  });
});

describe('blindSpot', () => {
  const rows = processRows(() => PS);
  const self = { pid: 4677, ppid: 1 };

  test('a list that shows this command and its parent can be used', () => {
    assert.equal(blindSpot(snapshot({ rows, self }), {}), null);
    assert.equal(blindSpot(snapshot({ rows, self }), { CLAUDE_PID: '41234' }), null);
  });

  test('a list without this command, its parent or its session cannot', () => {
    assert.match(blindSpot(snapshot({ rows, self: { pid: 99, ppid: 1 } }), {}), /does not show/);
    assert.match(blindSpot(snapshot({ rows, self: { pid: 1, ppid: 98 } }), {}), /does not show/);
    assert.match(blindSpot(snapshot({ rows, self }), { CLAUDE_PID: '5555' }), /does not show/);
  });

  test('a list that could not be read cannot either', () => {
    assert.match(blindSpot(snapshot({ rows: null, self }), {}), /could not be read/);
    assert.match(blindSpot(snapshot({ rows: [], self }), {}), /could not be read/);
  });
});

describe('mentions', () => {
  test('a path is named when nothing continues its last name', () => {
    assert.equal(mentions('chrome --user-data-dir=/c/scoped_dirAB', '/c/scoped_dirAB'), true);
    assert.equal(
      mentions('chrome --user-data-dir=/c/scoped_dirAB/Default', '/c/scoped_dirAB'),
      true,
    );
    assert.equal(mentions('chrome "/c/scoped_dirAB" --x', '/c/scoped_dirAB'), true);
  });

  test('a longer name is another folder', () => {
    assert.equal(mentions('chrome --user-data-dir=/c/scoped_dirABC', '/c/scoped_dirAB'), false);
    assert.equal(mentions('rm /c/scoped_dirAB.ckit-trash-x', '/c/scoped_dirAB'), false);
    assert.equal(mentions('a /c/scoped_dirABC b /c/scoped_dirAB', '/c/scoped_dirAB'), true);
    assert.equal(mentions('chrome', '/c/scoped_dirAB'), false);
  });
});

describe('refsUnder and usersOf', () => {
  const LSOF = [
    'p41234',
    'fcwd',
    'n/srv/u/.config/google-chrome-headless/scoped_dirAb12Cd',
    'f12',
    'n/srv/u/.config/google-chrome-headless/scoped_dirAb12Cd/Default/Cookies',
    'f13',
    'n/usr/lib/x.so',
    'p4677',
    'fcwd',
    'n/srv/u/project',
    'p7',
    'ftxt',
    'n/srv/u/.npm/_npx/0123456789abcdef/node_modules/x/cli.js (deleted)',
  ].join('\n');
  const rows = processRows(() => PS);
  const self = { pid: 4677, ppid: 1 };
  const root = '/srv/u/.config/google-chrome-headless';

  test('without /proc the open files come from one lsof answer', () => {
    const asked = [];
    const lsof = (uid) => (asked.push(uid), LSOF);
    const snap = snapshot({ rows, self, proc: false, lsof, uid: 1000 });
    const refs = refsUnder(snap, [root, '/srv/u/.npm/_npx', null]);
    assert.deepEqual(asked, [1000]);
    assert.equal(refs.known, true);
    assert.deepEqual([...refs.byPid.keys()].sort(), [41234, 7]);
    assert.equal(refs.byPid.get(41234).length, 2);
    assert.match(refs.byPid.get(7)[0], /cli\.js$/);
    assert.deepEqual(usersOf(`${root}/scoped_dirAb12Cd`, snap, refs), [41234]);
    assert.deepEqual(usersOf('/srv/u/.npm/_npx/0123456789abcdef', snap, refs), [7]);
    assert.deepEqual(usersOf(`${root}/scoped_dirZz`, snap, refs), []);
  });

  test('an lsof that fails, or does not show this command, tells nothing', () => {
    const blind = (out) =>
      refsUnder(snapshot({ rows, self, proc: false, lsof: () => out, uid: 1000 }), [root]).known;
    assert.equal(blind(null), false);
    assert.equal(blind(''), false);
    assert.equal(blind('p9\nfcwd\nn/tmp'), false);
  });

  test('a command line that names the folder counts without any open file', () => {
    const snap = snapshot({ rows, self, proc: false, lsof: () => 'p4677\nfcwd\nn/', uid: 1000 });
    const refs = refsUnder(snap, [root]);
    assert.equal(refs.byPid.size, 0);
    assert.deepEqual(usersOf(`${root}/scoped_dirAb12Cd`, snap, refs), [41234]);
  });

  const canSee = hasProc() || spawnSync('lsof', ['-v'], { encoding: 'utf8' }).error === undefined;
  test('a live process inside a folder is found', { skip: !canSee }, async () => {
    const dir = path.join(base, 'held');
    const other = path.join(base, 'held-too');
    fs.mkdirSync(dir);
    fs.mkdirSync(other);
    const out = fs.openSync(path.join(other, 'log.txt'), 'w');
    const child = spawn(
      process.execPath,
      ['-e', "process.stdin.on('end', () => process.exit(0)).resume();"],
      { cwd: dir, stdio: ['pipe', out, 'ignore'] },
    );
    await new Promise((resolve, reject) => child.on('spawn', resolve).on('error', reject));
    children.push(child);
    fs.closeSync(out);
    const snap = snapshot();
    const refs = refsUnder(snap, [base]);
    assert.equal(refs.known, true);
    assert.deepEqual(usersOf(dir, snap, refs), [child.pid]);
    assert.deepEqual(usersOf(other, snap, refs), [child.pid]);
    assert.deepEqual(usersOf(path.join(base, 'nobody'), snap, refs), []);
  });
});

describe('start marks', () => {
  const born = (mark) => () => mark;

  test('two marks of one kind must be equal', () => {
    assert.equal(sameStart('1783031', 5, born('1783031')), true);
    assert.equal(sameStart('1783031', 5, born('1783032')), false);
  });

  test('the blanks of a date do not matter', () => {
    const mark = born('Thu Dec 3 01:26:35 2026');
    assert.equal(sameStart('Thu Dec  3 01:26:35 2026', 5, mark), true);
    assert.equal(sameStart(' Thu Dec  3 01:26:35 2026\n', 5, mark), true);
    assert.equal(sameStart('Thu Dec  3 01:26:36 2026', 5, mark), false);
  });

  test('what cannot be compared does not prove another process', () => {
    assert.equal(sameStart('1783031', 5, born('Thu Dec 3 01:26:35 2026')), true);
    assert.equal(sameStart('1783031', 5, born(null)), true);
    assert.equal(sameStart(null, 5, born('1783031')), true);
    assert.equal(sameStart('', 5, born('1783031')), true);
  });

  test('a recorded process still runs only as that same process', () => {
    const mine = startTicks(process.pid);
    assert.equal(stillRuns(process.pid, mine), true);
    assert.equal(stillRuns(process.pid, undefined), true);
    assert.equal(stillRuns(process.pid, '1', { born: born('2') }), false);
    assert.equal(stillRuns(process.pid, mine, { alive: () => false }), false);
    assert.equal(stillRuns(0, mine), false);
    assert.equal(stillRuns(Number.NaN, mine), false);
  });
});

describe('what a process is', () => {
  test('the program is known by device and inode', { skip: !hasProc() }, () => {
    const stat = fs.statSync(process.execPath);
    assert.deepEqual(programOf(process.pid), { dev: stat.dev, ino: stat.ino });
    assert.equal(programOf(2 ** 22 + 7), null);
  });

  test('the environment of an own process can be read', { skip: !hasProc() }, () => {
    assert.equal(envOf(process.pid).PATH, process.env.PATH);
    assert.equal(envOf(2 ** 22 + 7), null);
  });

  test('Claude Code and Chrome are told by their command line', () => {
    const row = (args) => ({ args });
    assert.equal(claudeLike(row('claude')), true);
    assert.equal(claudeLike(row('/srv/u/.local/bin/claude --resume x')), true);
    assert.equal(claudeLike(row('node /x/@anthropic-ai/claude-code/cli.js')), true);
    assert.equal(claudeLike(row('claude-desktop')), false);
    assert.equal(claudeLike(row('vim claude.md')), false);
    assert.equal(chromeLike(row('/opt/google/chrome/chrome --type=renderer')), true);
    assert.equal(chromeLike(row('chrome-headless-shell --remote-debugging-port=0')), true);
    assert.equal(chromeLike(row('chromium-browser')), true);
    assert.equal(chromeLike(row('node chrome.js')), false);
  });
});
