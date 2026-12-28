// Run: node --test src/lib/cache-leftovers.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import {
  age,
  base,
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
  outside,
  places,
  PLATFORM,
  rowsOf,
  seen,
  WAIT,
} from './cache-fixture.mjs';

const { agyRows, chromeItems, kitRows, leftoverPaths, npxItems, packageRows, tempRows } =
  await import('./cache-leftovers.mjs');
const { snapshot } = await import('./cache-procs.mjs');
const { makeContext } = await import('./cache-scan.mjs');
const { hasProc } = await import('./procfs.mjs');

const NOW = Date.now();
const ME = process.pid;
const UID = process.getuid();
const LIVE = DEAD + 1;
const TRASH = '.ckit-trash-abc123-0a1b2c';

after(cleanUp);
afterEach(endChildren);
beforeEach(() => {
  for (const target of [home, ENV.CLAUDE_KIT_STATE_DIR])
    fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(home);
});

const ctxOf = ({ rows = rowsOf(), proc = hasProc(), lsof = seen(), ...options } = {}) =>
  makeContext({
    env: { ...process.env },
    cache: {},
    now: NOW,
    host: HOST,
    platform: PLATFORM,
    domain: DOMAIN,
    readsNoted: () => true,
    alive: (pid) => pid === LIVE || pid === ME,
    snap: snapshot({ rows, proc, lsof }),
    ...options,
  });
const verdicts = (found) =>
  found.items.map((item) => [
    path.relative(home, item.path),
    item.verdict === 'clean' ? 'clean' : item.code,
  ]);
const verdictOf = (found, name) =>
  [
    ...new Set(
      found.items
        .filter((item) => item.label.startsWith(name))
        .map((item) => (item.verdict === 'clean' ? 'clean' : item.code)),
    ),
  ].join('+');
const reasonOf = (found, name) => found.items.find((item) => item.label.startsWith(name))?.reason;
const chrome = (args = '/opt/google/chrome/chrome --headless', fields = {}) => ({
  pid: LIVE,
  ppid: 1,
  uid: UID,
  start: NOW,
  args,
  ...fields,
});

describe('chromeItems', () => {
  const parts = (name) => [
    path.join(places.chromeConfig, name),
    path.join(places.chromeCache, name),
  ];
  function profile(name, days, { lock = null, cacheDays = days } = {}) {
    const [config, cache] = parts(name);
    file(path.join(config, 'Default', 'Cookies'), 'c'.repeat(3000));
    file(path.join(cache, 'Default', 'Cache', 'data_0'), 'd'.repeat(5000));
    if (lock) fs.symlinkSync(lock, path.join(config, 'SingletonLock'));
    age(config, days, NOW);
    age(cache, cacheDays, NOW);
    return config;
  }

  test('a profile nobody holds goes a day after its last write, with its cache folder', () => {
    profile('scoped_dirAAAAAA', 2);
    profile('scoped_dirBBBBBB', 0.5);
    profile('scoped_dirCCCCCC', 3, { cacheDays: 0.2 });
    const found = chromeItems(ctxOf());
    assert.equal(found.blocked, null);
    assert.deepEqual(verdicts(found), [
      ['.config/google-chrome-headless/scoped_dirAAAAAA', 'clean'],
      ['.cache/google-chrome-headless/scoped_dirAAAAAA', 'clean'],
      ['.config/google-chrome-headless/scoped_dirBBBBBB', 'recent'],
      ['.cache/google-chrome-headless/scoped_dirBBBBBB', 'recent'],
      ['.config/google-chrome-headless/scoped_dirCCCCCC', 'recent'],
      ['.cache/google-chrome-headless/scoped_dirCCCCCC', 'recent'],
    ]);
    assert.match(reasonOf(found, 'scoped_dirBBBBBB'), /^written .* unused from /);
    const item = found.items[0];
    assert.deepEqual(
      [item.kind, item.label, item.sign],
      ['dir', 'scoped_dirAAAAAA (profile)', 'written'],
    );
    assert.equal(found.items[1].label, 'scoped_dirAAAAAA (cache)');
    assert.ok(item.bytes >= 3000);
    assert.deepEqual(Object.keys(item.stamp), ['dev', 'ino', 'birthtimeMs']);
    assert.equal(verdictOf(chromeItems(ctxOf({ older: 5 })), 'scoped_dirAAAAAA'), 'recent');
  });

  test('only real folders with the name Chrome gives a profile count', () => {
    profile('scoped_dirAAAAAA', 2);
    age(dir(places.chromeConfig, 'Default'), 9, NOW);
    age(dir(places.chromeConfig, 'scoped_dir'), 9, NOW);
    age(dir(places.chromeConfig, 'scoped_dirAAAAAA.bak'), 9, NOW);
    age(file(path.join(places.chromeConfig, 'scoped_dirDDDDDD')), 9, NOW);
    const victim = dir(outside, 'victim-profile');
    fs.symlinkSync(victim, path.join(places.chromeConfig, 'scoped_dirEEEEEE'));
    const found = chromeItems(ctxOf());
    assert.deepEqual(
      [...new Set(found.items.map((item) => path.basename(item.path)))],
      ['scoped_dirAAAAAA'],
    );
  });

  test('a lock of a browser that is gone does not keep the profile', () => {
    profile('scoped_dirAAAAAA', 2, { lock: `${HOST}-${DEAD}` });
    profile('scoped_dirBBBBBB', 2, { lock: `${HOST}-${ME}` });
    const found = chromeItems(ctxOf());
    assert.equal(verdictOf(found, 'scoped_dirAAAAAA'), 'clean');
    assert.equal(verdictOf(found, 'scoped_dirBBBBBB'), 'clean', 'the pid now runs another program');
  });

  test('a lock of a running browser keeps the profile and its cache folder', () => {
    profile('scoped_dirAAAAAA', 2, { lock: `${HOST}-${LIVE}` });
    const listed = chromeItems(ctxOf({ rows: rowsOf(chrome()) }));
    assert.equal(verdictOf(listed, 'scoped_dirAAAAAA'), 'in-use');
    assert.match(reasonOf(listed, 'scoped_dirAAAAAA'), /a browser holds its lock/);
    assert.equal(verdictOf(chromeItems(ctxOf()), 'scoped_dirAAAAAA'), 'in-use', 'not in the list');
  });

  test('a lock ckit cannot judge keeps the profile', () => {
    profile('scoped_dirAAAAAA', 2, { lock: `another-host-${DEAD}` });
    profile('scoped_dirBBBBBB', 2, { lock: 'garbage' });
    profile('scoped_dirCCCCCC', 2);
    file(path.join(places.chromeConfig, 'scoped_dirCCCCCC', 'SingletonLock'), 'not a link');
    age(path.join(places.chromeConfig, 'scoped_dirCCCCCC'), 2, NOW);
    const found = chromeItems(ctxOf());
    assert.equal(verdictOf(found, 'scoped_dirAAAAAA'), 'unknown');
    assert.match(reasonOf(found, 'scoped_dirAAAAAA'), /another machine \(another-host\)/);
    assert.equal(verdictOf(found, 'scoped_dirBBBBBB'), 'unknown');
    assert.equal(verdictOf(found, 'scoped_dirCCCCCC'), 'unknown');
  });

  test('a command line that names the folder keeps it', () => {
    const config = profile('scoped_dirAAAAAA', 2);
    profile('scoped_dirAAAAAAB', 2);
    const rows = rowsOf(chrome(`/opt/google/chrome/chrome --user-data-dir=${config} --headless`));
    const found = chromeItems(ctxOf({ rows }));
    assert.equal(verdictOf(found, 'scoped_dirAAAAAA'), 'in-use+clean');
    assert.deepEqual(
      found.items.filter((item) => item.verdict === 'clean').map((item) => item.label),
      ['scoped_dirAAAAAAB (profile)', 'scoped_dirAAAAAAB (cache)'],
    );
  });

  test('a process with a file open in the cache folder keeps both parts', async () => {
    profile('scoped_dirAAAAAA', 2);
    const cwd = path.join(places.chromeCache, 'scoped_dirAAAAAA', 'Default');
    const child = await hold(process.execPath, WAIT, { cwd });
    const row = { pid: child.pid, ppid: ME, uid: UID, start: NOW, args: 'node -e wait' };
    const found = chromeItems(ctxOf({ rows: rowsOf(row), lsof: seen([child.pid, cwd]) }));
    assert.equal(verdictOf(found, 'scoped_dirAAAAAA'), 'in-use');
    assert.match(reasonOf(found, 'scoped_dirAAAAAA'), /1 process uses it/);
  });

  test('where ckit cannot see open files, or another user runs a browser, nothing goes', () => {
    profile('scoped_dirAAAAAA', 2);
    const blind = chromeItems(ctxOf({ proc: false, lsof: () => null }));
    assert.match(blind.blocked, /cannot see which files/);
    assert.equal(verdictOf(blind, 'scoped_dirAAAAAA'), 'unknown');
    const other = chromeItems(ctxOf({ rows: rowsOf(chrome(undefined, { uid: UID + 1 })) }));
    assert.match(other.blocked, /a browser of another user/);
  });

  test('a folder that is a link stops the group, and nothing behind it is listed', () => {
    profile('scoped_dirAAAAAA', 2);
    const real = dir(outside, 'chrome-cache', 'scoped_dirZZZZZZ');
    fs.rmSync(places.chromeCache, { recursive: true });
    fs.symlinkSync(path.dirname(real), places.chromeCache);
    const found = chromeItems(ctxOf());
    assert.match(found.blocked, /google-chrome-headless: (it is not a folder|a link stands)/);
    assert.deepEqual(
      found.items.map((item) => [path.basename(item.path), item.verdict]),
      [['scoped_dirAAAAAA', 'skip']],
    );
  });

  test('a folder left renamed by an interrupted clean can go at once, unless it is held', () => {
    profile(`scoped_dirAAAAAA${TRASH}`, 0);
    profile(`scoped_dirBBBBBB${TRASH}`, 0, { lock: `${HOST}-${LIVE}` });
    const found = chromeItems(ctxOf({ rows: rowsOf(chrome()) }));
    assert.equal(verdictOf(found, 'scoped_dirAAAAAA'), 'clean');
    assert.equal(verdictOf(found, 'scoped_dirBBBBBB'), 'in-use');
  });

  test('macOS has no known place for these profiles', () => {
    profile('scoped_dirAAAAAA', 2);
    const found = chromeItems(ctxOf({ platform: 'darwin' }));
    assert.deepEqual([found.blocked, found.items], [null, []]);
  });
});

describe('npxItems', () => {
  function copy(name, packages, days) {
    const made = dir(places.npx, name);
    file(path.join(made, 'package.json'), { _npx: { packages } });
    file(path.join(made, 'package-lock.json'), '{}');
    file(path.join(made, 'node_modules', 'tool', 'cli.js'), 'z'.repeat(7000));
    return age(made, days, NOW);
  }
  const A = '0123456789abcdef';
  const B = 'fedcba9876543210';
  const C = '00000000aaaaaaaa';

  test('a copy goes when no file of it was read for 30 days and a day', () => {
    copy(A, ['tool@1'], 40);
    copy(B, ['other'], 30.5);
    copy(C, ['@scope/third@^2'], 3);
    const found = npxItems(ctxOf());
    assert.equal(found.blocked, null);
    assert.deepEqual(verdicts(found), [
      [`.npm/_npx/${C}`, 'recent'],
      [`.npm/_npx/${A}`, 'clean'],
      [`.npm/_npx/${B}`, 'recent'],
    ]);
    assert.deepEqual(
      found.items.map((item) => item.label),
      [`${C} (@scope/third@^2)`, `${A} (tool@1)`, `${B} (other)`],
    );
    assert.match(reasonOf(found, B), /^read .* unused from /);
    assert.equal(found.items[1].sign, 'read');
    assert.ok(found.items[1].bytes >= 7000);
    assert.equal(verdictOf(npxItems(ctxOf({ older: 60 })), A), 'recent');
    assert.equal(verdictOf(npxItems(ctxOf({ older: 2 })), C), 'clean');
  });

  test('a recent write counts even when nothing was read', () => {
    const made = copy(A, ['tool'], 40);
    const fresh = new Date(NOW - 3_600_000);
    fs.utimesSync(path.join(made, 'node_modules'), new Date(NOW - 40 * 86_400_000), fresh);
    const found = npxItems(ctxOf());
    assert.equal(verdictOf(found, A), 'recent');
    assert.match(reasonOf(found, A), /^written /);
  });

  test('looking at a copy is not using it', () => {
    const cli = path.join(copy(A, ['tool'], 40), 'node_modules', 'tool', 'cli.js');
    const before = fs.statSync(cli).atimeMs;
    assert.equal(verdictOf(npxItems(ctxOf()), A), 'clean');
    assert.equal(verdictOf(npxItems(ctxOf()), A), 'clean');
    assert.equal(fs.statSync(cli).atimeMs, before);
  });

  test('only folders that npx made count', () => {
    copy(A, ['tool'], 40);
    age(dir(places.npx, B), 40, NOW);
    age(file(path.join(places.npx, C, 'package.json'), {}), 40, NOW);
    age(dir(places.npx, 'not-a-hash'), 40, NOW);
    const victim = dir(outside, 'victim-npx', 'node_modules');
    fs.symlinkSync(path.dirname(victim), path.join(places.npx, 'aaaaaaaaaaaaaaaa'));
    assert.deepEqual(
      npxItems(ctxOf()).items.map((item) => item.label),
      [`${A} (tool)`],
    );
  });

  test('a copy npm is installing into, or one a process runs from, stays', async () => {
    file(path.join(copy(A, ['tool'], 40), 'concurrency.lock'));
    age(path.join(places.npx, A), 40, NOW);
    const held = copy(B, ['other'], 40);
    const cwd = path.join(held, 'node_modules');
    const child = await hold(process.execPath, WAIT, { cwd });
    age(held, 40, NOW);
    const row = { pid: child.pid, ppid: ME, uid: UID, start: NOW, args: 'node -e wait' };
    const found = npxItems(ctxOf({ rows: rowsOf(row), lsof: seen([child.pid, cwd]) }));
    assert.match(reasonOf(found, A), /npm holds a lock/);
    assert.equal(verdictOf(found, B), 'in-use');
  });

  test('a copy approved through the install guard is not a leftover', () => {
    copy(A, ['tool@1', 'helper'], 40);
    copy(B, ['other'], 40);
    file(path.join(ENV.CLAUDE_KIT_STATE_DIR, 'installs', 'notes', 'abc123-0a1b2c.json'), {
      id: 'abc123-0a1b2c',
      at: new Date(NOW).toISOString(),
      kind: 'runner',
      family: 'npm',
      tool: 'npx',
      names: ['tool', 'helper'],
      specs: ['helper', 'tool@1'],
    });
    const found = npxItems(ctxOf());
    assert.equal(verdictOf(found, A), 'kept');
    assert.match(reasonOf(found, A), /approved through the install guard/);
    assert.equal(verdictOf(found, B), 'clean');
  });

  test('where reads are not noted, open files are hidden or an install runs, nothing goes', () => {
    copy(A, ['tool'], 40);
    const silent = npxItems(ctxOf({ readsNoted: () => false }));
    assert.match(silent.blocked, /does not tell when a file was last read/);
    assert.equal(verdictOf(silent, A), 'unknown');
    assert.match(npxItems(ctxOf({ proc: false, lsof: () => null })).blocked, /cannot see/);
    file(path.join(ENV.CLAUDE_KIT_STATE_DIR, 'installs', 'locks', 'toolbox'));
    assert.match(npxItems(ctxOf()).blocked, /`ckit installs` is at work/);
  });

  test('the package names shown are plain text, never a path to follow', () => {
    copy(A, ['ok@1', 'bad\u001b[31m', '../../victim', 7, 'x'.repeat(90)], 40);
    file(path.join(places.npx, B, 'package.json'), '{"_npx":');
    dir(places.npx, B, 'node_modules');
    age(path.join(places.npx, B), 40, NOW);
    const labels = npxItems(ctxOf()).items.map((item) => item.label);
    assert.deepEqual(labels, [`${A} (ok@1 ../../victim)`, B]);
  });

  test('a copy left renamed by an interrupted clean can go at once', () => {
    age(dir(places.npx, `${A}${TRASH}`, 'node_modules'), 0, NOW);
    assert.equal(verdictOf(npxItems(ctxOf()), A), 'clean');
  });

  test('a cache folder that is a link stops the group', () => {
    dir(path.dirname(places.npx));
    fs.symlinkSync(dir(outside, 'victim-npx-root'), places.npx);
    const found = npxItems(ctxOf());
    assert.match(found.blocked, /_npx: (it is not a folder|a link stands)/);
    assert.deepEqual(found.items, []);
  });
});

describe('what is only reported', () => {
  test('the places of leftovers follow the platform and the npm cache setting', () => {
    const paths = { configHome: '/c', caches: '/k' };
    const linux = leftoverPaths({ env: {}, platform: 'linux', paths });
    assert.deepEqual(linux.chrome, ['/c/google-chrome-headless', '/k/google-chrome-headless']);
    assert.equal(linux.npx, path.join(home, '.npm', '_npx'));
    assert.deepEqual(leftoverPaths({ env: {}, platform: 'darwin', paths }).chrome, []);
    const moved = leftoverPaths({ env: { npm_config_cache: outside }, platform: 'linux', paths });
    assert.equal(moved.npx, path.join(outside, '_npx'));
  });

  test('Antigravity is measured and left alone', () => {
    assert.deepEqual(agyRows({ home }), []);
    file(path.join(home, '.gemini', 'antigravity-cli', 'brain', 'talk.json'), 'a'.repeat(9000));
    file(path.join(home, '.local', 'bin', 'agy.1795061351504632136.old'), 'b'.repeat(5000));
    file(path.join(home, '.local', 'bin', 'agy'), 'current');
    const rows = agyRows({ home });
    assert.deepEqual(
      rows.map((row) => row.label),
      ['~/.gemini/antigravity-cli', '~/.local/bin/agy.1795061351504632136.old'],
    );
    assert.ok(rows[0].bytes >= 9000 && rows[1].bytes >= 5000);
    assert.match(rows[0].text, /ckit removes nothing here/);
  });

  test('temp files of sessions and the state of ckit are measured', () => {
    const env = { ...process.env, CLAUDE_CODE_TMPDIR: path.join(base, 'tmp') };
    assert.deepEqual(tempRows(ctxOf({ env })), []);
    file(path.join(base, 'tmp', `claude-${UID}`, 'scratchpad', 'note.txt'), 'n'.repeat(6000));
    const [row] = tempRows(ctxOf({ env }));
    assert.equal(row.label, 'temp files');
    assert.ok(row.bytes >= 6000);
    assert.match(row.text, /a resumed session still needs/);
    assert.deepEqual(kitRows(), []);
    file(path.join(ENV.CLAUDE_KIT_STATE_DIR, 'x.json'), '{}');
    assert.match(kitRows()[0].text, /prunes itself/);
  });

  test('shared package caches come with the cleaner of their own tool', () => {
    dir(home, '.npm', '_cacache');
    dir(home, '.cache', 'pnpm');
    dir(home, '.bun', 'install', 'cache');
    const rows = packageRows(ctxOf(), () => 1024);
    assert.deepEqual(
      rows.map((row) => [row.label, row.bytes]),
      [
        ['npm cache', 1024],
        ['pnpm cache', 1024],
        ['bun cache', 1024],
      ],
    );
    assert.match(
      rows[0].text,
      /^~\/\.npm\/_cacache · shared by every project · .*`npm cache verify`$/,
    );
    assert.equal(rows[1].text, '~/.cache/pnpm · shared by every project');
  });

  test('the pnpm store is where pnpm keeps it on this system', () => {
    dir(home, '.local', 'share', 'pnpm', 'store');
    dir(home, 'Library', 'pnpm', 'store');
    const store = (platform) =>
      packageRows(ctxOf({ platform }), () => 1024).find((row) => row.label === 'pnpm store').text;
    assert.match(store('linux'), /^~\/\.local\/share\/pnpm\/store · /);
    assert.match(store('darwin'), /^~\/Library\/pnpm\/store · /);
  });
});
