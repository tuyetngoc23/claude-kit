// Run: node --test src/lib/cache-claude-rules.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import {
  age,
  cleanUp,
  DAY,
  DEAD,
  dir,
  DOMAIN,
  endChildren,
  file,
  hold,
  home,
  HOST,
  outside,
  places,
  PLATFORM,
  program,
  rowsOf,
  runsFrom,
  seen,
  WAIT,
} from './cache-fixture.mjs';

const { logItems, pluginItems, versionItems } = await import('./cache-claude-rules.mjs');
const { snapshot } = await import('./cache-procs.mjs');
const { makeContext } = await import('./cache-scan.mjs');
const { hasProc } = await import('./procfs.mjs');
const { startTicks } = await import('./scope.mjs');

const NOW = Date.now();
const ME = process.pid;
const UID = process.getuid();
const BINARY_BYTES = 5000;

after(cleanUp);
afterEach(endChildren);
beforeEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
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
    snap: snapshot({ rows, proc, lsof }),
    ...options,
  });
const verdicts = (found) =>
  Object.fromEntries(
    found.items.map((item) => [item.label, item.verdict === 'clean' ? 'clean' : item.code]),
  );
const reasonOf = (found, label) => found.items.find((item) => item.label === label)?.reason;

// To the rules a version is a file with a name; only one that must run is a program.
function binary(version, days, make = (target) => file(target, 'b'.repeat(BINARY_BYTES))) {
  const target = make(path.join(dir(places.versions), version));
  fs.chmodSync(target, 0o755);
  return age(target, days, NOW);
}
function launch(target) {
  dir(path.dirname(places.launcher));
  fs.rmSync(places.launcher, { force: true });
  fs.symlinkSync(target, places.launcher);
}
const session = (pid, fields) =>
  file(path.join(places.config, 'sessions', `${pid}.json`), {
    pid,
    procStart: startTicks(pid),
    version: '2.1.335',
    pidDomain: DOMAIN,
    ...fields,
  });

describe('versionItems where /proc tells what runs', { skip: !hasProc() }, () => {
  test('what runs, what `claude` starts and the newest spare stay; the older rest can go', async () => {
    launch(binary('2.1.335', 0.5));
    const running = binary('2.1.334', 5, program);
    binary('2.1.333', 3);
    binary('2.1.332', 4);
    binary('2.1.331', 10);
    const child = await hold(running, WAIT);
    age(running, 5, NOW);
    const row = { pid: child.pid, ppid: ME, uid: UID, start: NOW, args: `${running} -e wait` };
    const found = versionItems(ctxOf({ rows: rowsOf(row) }));
    assert.ok(runsFrom(child.pid, running), 'the program of this test still runs from its file');
    assert.equal(found.blocked, null);
    assert.deepEqual(verdicts(found), {
      '2.1.331': 'clean',
      '2.1.332': 'clean',
      '2.1.333': 'kept',
      '2.1.334': 'in-use',
      '2.1.335': 'in-use',
    });
    assert.match(reasonOf(found, '2.1.335'), /the `claude` command starts it/);
    assert.match(reasonOf(found, '2.1.334'), /1 process runs it/);
    assert.match(reasonOf(found, '2.1.333'), /newest spare stays/);
    const item = found.items[0];
    assert.equal(item.kind, 'file');
    assert.equal(item.path, path.join(places.versions, '2.1.331'));
    assert.ok(item.bytes >= BINARY_BYTES);
    assert.deepEqual(Object.keys(item.stamp), ['dev', 'ino', 'birthtimeMs', 'size', 'mtimeMs']);
  });

  test('a lock of a live process and a registered session protect their versions', () => {
    launch(binary('2.1.335', 0.5));
    binary('2.1.330', 9);
    binary('2.1.329', 9);
    binary('2.1.328', 3);
    binary('2.1.327', 6);
    file(path.join(places.locks, '2.1.330.lock'), { pid: ME, version: '2.1.330' });
    file(path.join(places.locks, `2.1.328#${DEAD}.lock`), { pid: DEAD });
    session(ME, { version: '2.1.329' });
    session(DEAD, { version: '2.1.327' });
    const found = versionItems(ctxOf());
    assert.equal(found.blocked, null);
    assert.deepEqual(verdicts(found), {
      '2.1.327': 'clean',
      '2.1.328': 'kept',
      '2.1.329': 'in-use',
      '2.1.330': 'in-use',
      '2.1.335': 'in-use',
    });
    assert.match(reasonOf(found, '2.1.330'), /holds its lock/);
    assert.match(reasonOf(found, '2.1.329'), /a session is registered on it/);
  });

  test('a spare started within the last two days stays, and the thresholds can be raised', () => {
    launch(binary('2.1.335', 0.5));
    binary('2.1.334', 0.2);
    binary('2.1.333', 1.5);
    binary('2.1.332', 2.5);
    assert.deepEqual(verdicts(versionItems(ctxOf())), {
      '2.1.332': 'clean',
      '2.1.333': 'recent',
      '2.1.334': 'kept',
      '2.1.335': 'in-use',
    });
    assert.match(reasonOf(versionItems(ctxOf()), '2.1.333'), /^last started .* unused from /);
    assert.equal(verdicts(versionItems(ctxOf({ older: 7 })))['2.1.332'], 'recent');
    const two = verdicts(versionItems(ctxOf({ cache: { keepVersions: 2 } })));
    assert.deepEqual([two['2.1.334'], two['2.1.333'], two['2.1.332']], ['kept', 'kept', 'clean']);
  });

  test('only executable files named like a version, directly in the folder, are binaries', () => {
    launch(binary('2.1.335', 0.5));
    binary('2.1.334', 9);
    binary('2.1.333', 9);
    fs.chmodSync(path.join(places.versions, '2.1.333'), 0o644);
    file(path.join(places.versions, 'latest'), 'x');
    file(path.join(places.versions, '2.1.332.tmp'), 'x');
    dir(places.versions, '2.1.331');
    fs.symlinkSync(
      file(path.join(outside, 'victim-binary')),
      path.join(places.versions, '2.1.330'),
    );
    assert.deepEqual(Object.keys(verdicts(versionItems(ctxOf()))), ['2.1.334', '2.1.335']);
  });

  const blockedBy = (prepare, options) => {
    launch(binary('2.1.335', 0.5));
    binary('2.1.334', 9);
    binary('2.1.333', 9);
    prepare();
    const found = versionItems(ctxOf(options?.()));
    assert.equal(
      found.items.some((item) => item.verdict === 'clean'),
      false,
    );
    return found.blocked;
  };

  test('without a `claude` command that points into the folder nothing can go', () => {
    assert.match(
      blockedBy(() => fs.rmSync(places.launcher)),
      /does not point into this folder/,
    );
    assert.match(
      blockedBy(() => launch(file(path.join(home, 'bin', 'claude-other')))),
      /does not point into this folder/,
    );
    assert.match(
      blockedBy(() => {
        fs.rmSync(places.launcher);
        file(places.launcher, 'a file of its own, no link');
      }),
      /does not point into this folder/,
    );
  });

  test('a lock or a registry entry ckit cannot read stops the whole group', () => {
    assert.match(
      blockedBy(() => file(path.join(places.locks, 'latest.lock'), { pid: DEAD })),
      /a lock in .* cannot be read/,
    );
    fs.rmSync(places.locks, { recursive: true });
    assert.match(
      blockedBy(() => file(path.join(places.config, 'sessions', `${ME}.json`), '{"pid":')),
      /registry entry of a running session cannot be read/,
    );
  });

  test('a session of another machine without its version stops the group', () => {
    const far = { pidDomain: 'linux:another-machine:pid:[1]' };
    assert.match(
      blockedBy(() => session(DEAD, { ...far, version: undefined })),
      /another machine or container/,
    );
    const found = (session(DEAD, { ...far, version: '2.1.333' }), versionItems(ctxOf()));
    assert.equal(found.blocked, null);
    assert.equal(verdicts(found)['2.1.333'], 'in-use');
  });

  test('a process list without the processes of other users stops the group', () => {
    const own = () => ({ rows: rowsOf().filter((row) => row.pid !== 1) });
    assert.match(
      blockedBy(() => {}, own),
      /only the processes of this user/,
    );
  });

  test(
    'a Claude Code process whose binary ckit may not see stops the group',
    { skip: UID === 0 },
    () => {
      const foreign = () => ({
        rows: rowsOf({ pid: 1, ppid: 0, uid: 0, start: 0, args: 'claude' }),
      });
      assert.match(
        blockedBy(() => {}, foreign),
        /cannot see its binary/,
      );
    },
  );

  test('a folder reached through a link is not searched', () => {
    const real = dir(outside, 'versions');
    file(path.join(real, '2.1.300'), 'b'.repeat(BINARY_BYTES));
    dir(path.dirname(places.versions));
    fs.symlinkSync(real, places.versions);
    const found = versionItems(ctxOf());
    assert.deepEqual(found.items, []);
    assert.match(found.blocked, /not a folder|a link stands/);
    fs.rmSync(real, { recursive: true });
  });
});

describe('versionItems where nothing tells what runs', () => {
  test('without /proc the binaries are listed and none can go', () => {
    launch(binary('2.1.335', 0.5));
    binary('2.1.334', 9);
    binary('2.1.333', 9);
    const found = versionItems(ctxOf({ proc: false }));
    assert.match(found.blocked, /only on Linux with \/proc/);
    assert.equal(found.items.length, 3);
    assert.equal(
      found.items.every((item) => item.verdict === 'skip'),
      true,
    );
  });

  test('no folder at all is an empty group', () => {
    assert.deepEqual(versionItems(ctxOf()), {
      category: 'claude-versions',
      blocked: null,
      items: [],
      notes: [],
    });
  });
});

describe('pluginItems', () => {
  const cache = (config = places.config) => path.join(config, 'plugins', 'cache');
  const version = (name, config = places.config) => {
    const made = dir(cache(config), 'market', 'tool', name);
    file(path.join(made, 'hooks', 'run.mjs'), 'x'.repeat(4000));
    return made;
  };
  const installed = (paths, config = places.config) => {
    const plugins = Object.fromEntries(
      paths.map((installPath, index) => [`tool${index}@market`, [{ scope: 'user', installPath }]]),
    );
    return file(path.join(config, 'plugins', 'installed_plugins.json'), { version: 2, plugins });
  };
  const orphan = (made, days) => age(file(path.join(made, '.orphaned_at'), `${NOW}`), days, NOW);
  const label = (name) => `market/tool/${name}`;

  test('a version stays while a list names it, and goes 14 days after it was replaced', () => {
    installed([version('1.0.0')]);
    orphan(version('0.9.0'), 15);
    orphan(version('0.8.0'), 13);
    const found = pluginItems(ctxOf());
    assert.equal(found.blocked, null);
    assert.deepEqual(verdicts(found), {
      [label('0.8.0')]: 'recent',
      [label('0.9.0')]: 'clean',
      [label('1.0.0')]: 'kept',
    });
    assert.match(reasonOf(found, label('0.8.0')), /^replaced .* unused from /);
    const item = found.items.find((entry) => entry.label === label('0.9.0'));
    assert.equal(item.kind, 'dir');
    assert.equal(item.path, path.join(cache(), 'market', 'tool', '0.9.0'));
    assert.ok(item.bytes >= 4000);
    assert.deepEqual(Object.keys(item.stamp), ['dev', 'ino', 'birthtimeMs']);
  });

  test('14 days is the floor: no setting makes ckit faster than Claude Code', () => {
    installed([version('1.0.0')]);
    orphan(version('0.9.0'), 10);
    const hurried = { older: 1, cache: { unusedDays: { 'claude-plugins': 2 } } };
    assert.equal(verdicts(pluginItems(ctxOf(hurried)))[label('0.9.0')], 'recent');
  });

  test('without the note of Claude Code the list itself dates the replacement', () => {
    const list = age(installed([version('1.0.0')]), 3, NOW);
    version('0.9.0');
    assert.equal(verdicts(pluginItems(ctxOf()))[label('0.9.0')], 'recent');
    age(list, 20, NOW);
    assert.equal(verdicts(pluginItems(ctxOf()))[label('0.9.0')], 'clean');
  });

  test('a version a live session has loaded stays', () => {
    installed([version('1.0.0')]);
    const loaded = orphan(version('0.9.0'), 20).replace(/\.orphaned_at$/, '.in_use');
    file(path.join(loaded, String(ME)), { pid: ME, procStart: startTicks(ME) });
    const gone = orphan(version('0.8.0'), 20).replace(/\.orphaned_at$/, '.in_use');
    file(path.join(gone, String(DEAD)), { pid: DEAD, procStart: '1' });
    const found = pluginItems(ctxOf());
    assert.equal(verdicts(found)[label('0.9.0')], 'in-use');
    assert.match(reasonOf(found, label('0.9.0')), /a session has it loaded/);
    assert.equal(verdicts(found)[label('0.8.0')], 'clean');
  });

  test('a Claude Code process older than the replacement keeps the version', () => {
    installed([version('1.0.0')]);
    orphan(version('0.9.0'), 20);
    const claude = (start) =>
      rowsOf({ pid: DEAD, ppid: 1, uid: UID, start, args: 'claude --resume' });
    const older = pluginItems(ctxOf({ rows: claude(NOW - 30 * DAY) }));
    assert.equal(verdicts(older)[label('0.9.0')], 'in-use');
    assert.match(reasonOf(older, label('0.9.0')), /started before it was replaced/);
    assert.equal(verdicts(pluginItems(ctxOf({ rows: claude(null) })))[label('0.9.0')], 'in-use');
    const younger = pluginItems(ctxOf({ rows: claude(NOW - 2 * DAY) }));
    assert.equal(verdicts(younger)[label('0.9.0')], 'clean');
  });

  test('the folder ckit itself runs from stays', () => {
    installed([version('1.0.0')]);
    const own = version('0.9.0');
    orphan(own, 20);
    const ctx = ctxOf();
    ctx.self = path.join(own, 'plugins', 'ckit');
    assert.match(reasonOf(pluginItems(ctx), label('0.9.0')), /ckit itself runs from it/);
  });

  test('a process that works in the folder keeps it', async () => {
    installed([version('1.0.0')]);
    const held = version('0.9.0');
    orphan(held, 20);
    const child = await hold(process.execPath, WAIT, { cwd: held });
    const row = { pid: child.pid, ppid: ME, uid: UID, start: NOW, args: 'node -e wait' };
    const ctx = ctxOf({ rows: rowsOf(row), lsof: seen([child.pid, held]) });
    assert.match(reasonOf(pluginItems(ctx), label('0.9.0')), /a process uses it/);
  });

  test('the list of one config directory protects a folder in another', () => {
    const work = path.join(home, '.claude-work');
    installed([version('1.0.0')]);
    orphan(version('0.9.0'), 20);
    installed([path.join(cache(), 'market', 'tool', '0.9.0')], work);
    const found = pluginItems(ctxOf());
    assert.equal(verdicts(found)[label('0.9.0')], 'kept');
  });

  test('a list that cannot be read stops every config directory', () => {
    const work = path.join(home, '.claude-work');
    installed([version('1.0.0')]);
    orphan(version('0.9.0'), 20);
    orphan(version('0.5.0', work), 20);
    file(path.join(work, 'plugins', 'installed_plugins.json'), '{"version":2,"plugins":');
    const found = pluginItems(ctxOf());
    assert.equal(
      found.items.some((item) => item.verdict === 'clean'),
      false,
    );
    assert.match(reasonOf(found, label('0.9.0')), /list of installed plugins of ~\/\.claude-work/);
    assert.equal(found.items.length, 3);
  });

  test('a missing, empty or unknown list protects nothing, so nothing goes', () => {
    orphan(version('0.9.0'), 20);
    dir(places.config, 'projects');
    assert.match(reasonOf(pluginItems(ctxOf()), label('0.9.0')), /no list of installed plugins/);
    file(path.join(places.config, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {},
    });
    assert.match(reasonOf(pluginItems(ctxOf()), label('0.9.0')), /is empty/);
    file(path.join(places.config, 'plugins', 'installed_plugins.json'), {
      version: 3,
      plugins: {},
    });
    assert.match(reasonOf(pluginItems(ctxOf()), label('0.9.0')), /cannot be read/);
  });

  test('a path in the list never becomes an item', () => {
    const victim = dir(outside, 'victim-plugin');
    file(path.join(victim, 'keep.txt'));
    installed([version('1.0.0'), victim, path.join(home, 'Documents')]);
    age(dir(home, 'Documents'), 40, NOW);
    orphan(version('0.9.0'), 20);
    const found = pluginItems(ctxOf());
    assert.deepEqual(Object.keys(verdicts(found)), [label('0.9.0'), label('1.0.0')]);
    assert.equal(
      found.items.every((item) => item.path.startsWith(`${cache()}${path.sep}`)),
      true,
    );
  });

  test('hidden folders, temporary downloads and links are not versions', () => {
    installed([version('1.0.0')]);
    orphan(dir(cache(), 'market', 'tool', '.staging'), 20);
    orphan(dir(cache(), 'market', 'tool', 'temp_git_123'), 20);
    orphan(dir(cache(), '.trash', 'tool', '0.1.0'), 20);
    file(path.join(cache(), 'market', 'tool', 'notes.txt'));
    fs.symlinkSync(dir(outside, 'victim-version'), path.join(cache(), 'market', 'tool', '0.2.0'));
    assert.deepEqual(Object.keys(verdicts(pluginItems(ctxOf()))), [label('1.0.0')]);
  });

  test('a cache folder reached through a link is left out with a note', () => {
    const real = dir(outside, 'plugin-cache', 'market', 'tool', '0.9.0');
    dir(places.config, 'plugins');
    fs.symlinkSync(path.join(outside, 'plugin-cache'), cache());
    const found = pluginItems(ctxOf());
    assert.deepEqual(found.items, []);
    assert.match(found.notes[0], /is left out/);
    assert.equal(fs.existsSync(real), true);
  });

  test('a variable that moves the plugin cache stops the group', () => {
    installed([version('1.0.0')]);
    orphan(version('0.9.0'), 20);
    const env = { ...process.env, CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(home, 'elsewhere') };
    const found = pluginItems(ctxOf({ env }));
    assert.match(found.blocked, /CLAUDE_CODE_PLUGIN_CACHE_DIR/);
    assert.equal(verdicts(found)[label('0.9.0')], 'unknown');
  });
});

describe('logItems', () => {
  const log = (project, server, name, days) =>
    age(
      file(path.join(places.logs, project, `mcp-logs-${server}`, name), 'y'.repeat(600)),
      days,
      NOW,
    );

  test('a log goes 30 days after it was last written, and no project is named', () => {
    log('-srv-project-secret', 'server-one', '2026-10-01T00-00-00-000Z.jsonl', 31);
    log('-srv-project-secret', 'server-one', '2026-11-20T00-00-00-000Z.jsonl', 29);
    log('-srv-other', 'server-two', '2026-09-01T10-20-30-456Z.jsonl', 90);
    const found = logItems(ctxOf());
    assert.equal(found.blocked, null);
    assert.deepEqual(verdicts(found), {
      'server-two/2026-09-01T10-20-30-456Z.jsonl': 'clean',
      'server-one/2026-10-01T00-00-00-000Z.jsonl': 'clean',
      'server-one/2026-11-20T00-00-00-000Z.jsonl': 'recent',
    });
    assert.equal(
      found.items.some((item) => /secret|other/.test(item.label)),
      false,
    );
    assert.equal(found.items[0].kind, 'file');
    assert.ok(found.items[0].bytes >= 600);
    assert.equal(
      verdicts(logItems(ctxOf({ older: 100 })))['server-two/2026-09-01T10-20-30-456Z.jsonl'],
      'recent',
    );
  });

  test('only files named by their date in a folder of MCP logs count', () => {
    log('-srv-project', 'server', 'notes.txt', 90);
    log('-srv-project', 'server', '2026-09-01.jsonl', 90);
    age(
      file(path.join(places.logs, '-srv-project', 'other', '2026-09-01T10-20-30-456Z.jsonl')),
      90,
      NOW,
    );
    age(file(path.join(places.logs, '2026-09-01T10-20-30-456Z.jsonl')), 90, NOW);
    const victim = file(path.join(outside, 'victim-logs', '2026-09-01T10-20-30-456Z.jsonl'));
    fs.symlinkSync(path.dirname(victim), path.join(places.logs, '-srv-project', 'mcp-logs-linked'));
    assert.deepEqual(logItems(ctxOf()).items, []);
  });
});
