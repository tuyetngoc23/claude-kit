// Run: node --test src/lib/cache-claude.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  claudePaths,
  configDirs,
  configReport,
  launcherTarget,
  ownDomain,
  readInstalled,
  readLocks,
  readSessions,
  readStrict,
  retentionDays,
} from './cache-claude.mjs';
import { hasProc } from './procfs.mjs';
import { startTicks } from './scope.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-cache-claude-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

const dir = (...parts) => {
  const made = path.join(...parts);
  fs.mkdirSync(made, { recursive: true });
  return made;
};
const file = (target, content = '') => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  return target;
};
// No process can have this pid: it lies above the highest one Linux and macOS give out.
const DEAD = 2 ** 22 + 7;
const ME = process.pid;
const BORN = startTicks(ME);

describe('claudePaths', () => {
  const home = dir(base, 'paths-home');

  test('the places are fixed under the home directory', () => {
    const paths = claudePaths({ env: {}, home, platform: 'linux', uid: 1000 });
    assert.equal(paths.versions, path.join(home, '.local', 'share', 'claude', 'versions'));
    assert.equal(paths.locks, path.join(home, '.local', 'state', 'claude', 'locks'));
    assert.equal(paths.launcher, path.join(home, '.local', 'bin', 'claude'));
    assert.equal(paths.logs, path.join(home, '.cache', 'claude-cli-nodejs'));
    assert.equal(paths.temp, '/tmp/claude-1000');
  });

  test('an XDG variable moves a place only when it holds a full path', () => {
    const data = dir(base, 'xdg-data');
    const env = { XDG_DATA_HOME: data, XDG_CACHE_HOME: 'relative/cache', CLAUDE_CODE_TMPDIR: '/t' };
    const paths = claudePaths({ env, home, platform: 'linux', uid: 7 });
    assert.equal(paths.versions, path.join(data, 'claude', 'versions'));
    assert.equal(paths.logs, path.join(home, '.cache', 'claude-cli-nodejs'));
    assert.equal(paths.temp, '/t/claude-7');
  });

  test('macOS keeps the logs under Library/Caches', () => {
    const paths = claudePaths({ env: {}, home, platform: 'darwin', uid: 501 });
    assert.equal(paths.logs, path.join(home, 'Library', 'Caches', 'claude-cli-nodejs'));
  });

  test('a base that is a link is resolved before names are appended', () => {
    const real = dir(base, 'real-share');
    const linked = path.join(base, 'linked-share');
    fs.symlinkSync(real, linked);
    const paths = claudePaths({ env: { XDG_DATA_HOME: linked }, home, platform: 'linux' });
    assert.equal(paths.versions, path.join(real, 'claude', 'versions'));
  });
});

describe('configDirs', () => {
  const home = dir(base, 'dirs-home');
  dir(home, '.claude');
  dir(home, '.claude-work', 'projects');
  dir(home, '.claude-old', 'sessions');
  file(path.join(home, '.claude-lists', 'plugins', 'installed_plugins.json'), {});
  dir(home, '.claude-kit', 'plugins');
  dir(home, '.claudette', 'projects');
  const far = dir(base, 'far-config');
  const names = (found) => found.map((entry) => path.basename(entry.dir));

  test('the default one and those in the home folder that look like one', () => {
    const found = configDirs({ env: {}, home });
    assert.deepEqual(names(found), ['.claude', '.claude-lists', '.claude-old', '.claude-work']);
    assert.deepEqual(found[0].from, ['default']);
    assert.deepEqual(found[3].from, ['home']);
  });

  test('the one of this session and the configured ones are added', () => {
    const env = { CLAUDE_CONFIG_DIR: path.join(home, '.claude-work') };
    const found = configDirs({ env, home, extra: [far, '~/.claude-kit', 'relative', 7] });
    assert.deepEqual(names(found), [
      '.claude',
      '.claude-kit',
      '.claude-lists',
      '.claude-old',
      '.claude-work',
      'far-config',
    ]);
    assert.deepEqual(found.find((entry) => entry.dir.endsWith('work')).from, ['env', 'home']);
    assert.deepEqual(found.at(-1).from, ['config']);
  });

  test('a link to a config directory is the same directory', () => {
    fs.symlinkSync(path.join(home, '.claude-work'), path.join(base, 'alias'));
    const found = configDirs({ env: { CLAUDE_CONFIG_DIR: path.join(base, 'alias') }, home });
    assert.equal(found.filter((entry) => entry.dir.endsWith('.claude-work')).length, 1);
  });

  test('running sessions tell where their config directory is', () => {
    const rows = [
      { pid: 11, uid: 5, args: 'claude' },
      { pid: 12, uid: 5, args: 'node server.js' },
      { pid: 13, uid: 6, args: 'claude' },
      { pid: 14, uid: 5, args: 'claude --resume' },
    ];
    const asked = [];
    const readEnv = (pid) => {
      asked.push(pid);
      return pid === 11 ? { CLAUDE_CONFIG_DIR: far } : null;
    };
    const found = configDirs({ env: {}, home, snap: { proc: true, uid: 5, rows }, readEnv });
    assert.deepEqual(asked, [11, 14]);
    assert.deepEqual(found.find((entry) => entry.dir === far).from, ['process']);
    const blind = configDirs({ env: {}, home, snap: { proc: false, uid: 5, rows }, readEnv });
    assert.equal(
      blind.some((entry) => entry.dir === far),
      false,
    );
  });

  test('a directory that is not there is not listed', () => {
    const found = configDirs({ env: { CLAUDE_CONFIG_DIR: path.join(base, 'gone') }, home: far });
    assert.deepEqual(found, []);
  });
});

describe('readSessions', () => {
  const HERE = 'linux:machine:pid:[1]';
  const config = dir(base, 'sessions-config');
  const entry = (pid, fields = {}) =>
    file(path.join(config, 'sessions', `${pid}.json`), {
      pid,
      procStart: BORN,
      version: '2.1.335',
      pidDomain: HERE,
      ...fields,
    });
  const read = (options = {}) => readSessions(config, { domain: HERE, ...options });
  const reset = () => fs.rmSync(path.join(config, 'sessions'), { recursive: true, force: true });

  test('a file of a running process with the same start mark is a live session', () => {
    reset();
    entry(ME);
    assert.deepEqual(read().live, [{ pid: ME, version: '2.1.335', elsewhere: false }]);
  });

  test('a pid that now belongs to a later process is a leftover', () => {
    reset();
    entry(ME, { procStart: BORN === '1' ? '2' : '1' });
    entry(DEAD);
    assert.deepEqual(read({ runs: (pid, mark) => pid === ME && mark === BORN }).live, []);
  });

  test('a file of another pid namespace, or of none, counts as live elsewhere', () => {
    reset();
    entry(DEAD, { pidDomain: 'linux:other:pid:[2]', version: '2.1.300' });
    entry(DEAD + 1, { pidDomain: undefined, version: 'odd' });
    assert.deepEqual(read().live, [
      { pid: DEAD, version: '2.1.300', elsewhere: true },
      { pid: DEAD + 1, version: null, elsewhere: true },
    ]);
  });

  test('where ckit cannot name its own namespace, the pid alone decides', () => {
    reset();
    entry(DEAD, { pidDomain: 'macos:x' });
    entry(ME, { pidDomain: 'macos:x' });
    assert.deepEqual(
      read({ domain: null }).live.map((session) => session.pid),
      [ME],
    );
  });

  test('a file that cannot be read counts only while its process runs', () => {
    reset();
    file(path.join(config, 'sessions', `${ME}.json`), '{"pid":');
    file(path.join(config, 'sessions', `${DEAD}.json`), 'junk');
    file(path.join(config, 'sessions', 'notes.json'), 'junk');
    file(path.join(config, 'sessions', `${DEAD + 2}.json`), { pid: 1 });
    assert.deepEqual(read(), { live: [], unread: [ME] });
  });

  test('no registry at all means no session', () => {
    assert.deepEqual(readSessions(path.join(base, 'no-config')), { live: [], unread: [] });
  });

  test('the real namespace has the form Claude Code writes', { skip: !hasProc() }, () => {
    assert.match(ownDomain('linux') ?? '', /^(linux:[0-9a-f]+:pid:\[\d+\])?$/);
    assert.equal(ownDomain('darwin'), null);
  });
});

describe('readInstalled', () => {
  const config = dir(base, 'plugins-config');
  const list = path.join(config, 'plugins', 'installed_plugins.json');
  const install = dir(config, 'plugins', 'cache', 'm', 'p', '1.0.0');
  const record = (installPath) => [{ scope: 'user', installPath, version: '1.0.0' }];

  test('a list of the known format gives the installed folders', () => {
    file(list, { version: 2, plugins: { 'p@m': record(install), 'q@m': record(install) } });
    const read = readInstalled(config);
    assert.equal(read.ok, true);
    assert.deepEqual(read.paths, [install, install]);
    assert.equal(read.mtimeMs, fs.statSync(list).mtimeMs);
  });

  test('a missing list is told apart from a damaged one', () => {
    const none = readInstalled(path.join(base, 'no-config'));
    assert.deepEqual([none.ok, none.missing, none.paths], [false, true, []]);
    file(list, '{"version":2,"plugins":');
    const damaged = readInstalled(config);
    assert.deepEqual([damaged.ok, damaged.missing], [false, undefined]);
    assert.match(damaged.why, /cannot be read/);
  });

  test('an unknown format is not read', () => {
    for (const content of [
      { version: 3, plugins: {} },
      { version: 2 },
      { version: 2, plugins: [] },
    ])
      assert.match(readInstalled((file(list, content), config)).why, /cannot be read/);
  });

  test('an entry without a full path spoils the list', () => {
    for (const plugins of [
      { 'p@m': record('../../victim') },
      { 'p@m': [{ scope: 'user' }] },
      { 'p@m': { installPath: install } },
    ])
      assert.match(readInstalled((file(list, { version: 2, plugins }), config)).why, /full path/);
  });

  test('an empty list is not a list that protects nothing', () => {
    file(list, { version: 2, plugins: {} });
    const read = readInstalled(config);
    assert.deepEqual([read.ok, read.empty], [false, true]);
  });
});

describe('readLocks', () => {
  const locks = dir(base, 'locks');
  const lock = (name, content) => file(path.join(locks, name), content);

  test('a lock protects its version while its process lives or cannot be read', () => {
    lock('2.1.335.lock', { pid: ME, version: '2.1.335' });
    lock(`2.1.334#${DEAD}.lock`, { pid: DEAD });
    lock('2.1.333.lock', 'not json');
    lock('2.1.332.lock', { pid: 'x' });
    lock('readme.txt', 'ignored');
    const read = readLocks(locks);
    assert.equal(read.ok, true);
    assert.deepEqual([...read.versions].sort(), ['2.1.332', '2.1.333', '2.1.335']);
  });

  test('a lock ckit cannot name spoils the whole reading', () => {
    lock('latest.lock', { pid: DEAD });
    assert.equal(readLocks(locks).ok, false);
  });

  test('no lock folder means no lock, a file in its place means no answer', () => {
    assert.deepEqual(readLocks(path.join(base, 'no-locks')), { ok: true, versions: new Set() });
    assert.equal(readLocks(lock('2.1.335.lock', {})).ok, false);
  });
});

describe('launcherTarget', () => {
  const versions = dir(base, 'launch', 'versions');
  const current = file(path.join(versions, '2.1.335'), 'bin');
  const launcher = path.join(base, 'launch', 'claude');
  const point = (target) => {
    fs.rmSync(launcher, { force: true });
    fs.symlinkSync(target, launcher);
    return launcherTarget({ launcher, versions });
  };

  test('a link straight into the versions folder names the current version', () => {
    assert.equal(point(current), current);
  });

  test('anything else names none', () => {
    assert.equal(point(file(path.join(base, 'launch', 'elsewhere'), 'bin')), null);
    assert.equal(point(file(path.join(versions, 'bundles', 'x'), 'bin')), null);
    assert.equal(point(path.join(versions, 'gone')), null);
    fs.rmSync(launcher, { force: true });
    assert.equal(launcherTarget({ launcher, versions }), null);
    fs.copyFileSync(current, launcher);
    assert.equal(launcherTarget({ launcher, versions }), null);
  });
});

describe('what a config directory holds', () => {
  const config = dir(base, 'report-config');

  test('the retention is 30 days unless the settings say otherwise', () => {
    assert.equal(retentionDays(config), 30);
    file(path.join(config, 'settings.json'), { cleanupPeriodDays: 90 });
    assert.equal(retentionDays(config), 90);
    file(path.join(config, 'settings.json'), { cleanupPeriodDays: 'long' });
    assert.equal(retentionDays(config), 30);
  });

  test('conversations, plugins and the rest are counted, and the last use is found', () => {
    const talk = file(path.join(config, 'projects', '-p', 'a.jsonl'), 'x'.repeat(9000));
    const plugin = file(
      path.join(config, 'plugins', 'cache', 'm', 'p', '1', 'a.js'),
      'y'.repeat(5000),
    );
    file(path.join(config, 'history.jsonl'), 'z'.repeat(100));
    const old = new Date(Date.now() - 40 * 86_400_000);
    for (const target of [talk, path.dirname(talk), path.join(config, 'projects')])
      fs.utimesSync(target, old, old);
    for (const name of ['history.jsonl', 'settings.json'])
      fs.utimesSync(path.join(config, name), old, old);
    const report = configReport(
      { dir: config, from: ['home'] },
      { live: [{ pid: 1 }], unread: [] },
    );
    assert.ok(report.parts.projects >= 9000 && report.parts.plugins >= 5000);
    assert.equal(report.bytes, report.parts.projects + report.parts.plugins + report.parts.other);
    assert.equal(report.sessions, 1);
    assert.equal(report.lastWrite, fs.statSync(talk).mtimeMs);
    assert.ok(fs.statSync(plugin).mtimeMs > report.lastWrite);
    assert.equal(report.retentionDays, 30);
  });
});

describe('readStrict', () => {
  test('missing, damaged and readable are three answers', () => {
    assert.deepEqual(readStrict(path.join(base, 'nothing.json')), { missing: true });
    assert.deepEqual(readStrict(file(path.join(base, 'bad.json'), '{')), { damaged: true });
    assert.deepEqual(readStrict(base), { damaged: true });
    assert.deepEqual(readStrict(file(path.join(base, 'good.json'), { a: 1 })), { value: { a: 1 } });
  });
});
