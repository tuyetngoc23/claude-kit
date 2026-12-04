// Run: node --test src/lib/cache-items.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  CLEAN,
  dayOf,
  days,
  entriesOf,
  group,
  guardItem,
  guardRoot,
  judge,
  keep,
  makeItem,
  measure,
  minuteOf,
  notesReads,
  plural,
  quiet,
  sameStamp,
  TOMB,
  tombOf,
} from './cache-items.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-cache-items-')));
const home = path.join(base, 'home');
const outside = path.join(base, 'outside');
after(() => fs.rmSync(base, { recursive: true, force: true }));

const dir = (...parts) => {
  const made = path.join(...parts);
  fs.mkdirSync(made, { recursive: true });
  return made;
};
const file = (target, bytes = 'x') => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
};
const DAY = 86_400_000;
const aged = (target, days, readDays = days) => {
  const [read, written] = [readDays, days].map((ago) => new Date(Date.now() - ago * DAY));
  fs.utimesSync(target, read, written);
};
const uid = process.getuid();

describe('guardRoot', () => {
  const root = dir(home, '.cache', 'tool');
  dir(outside, 'tool');

  test('a real folder of this user inside the home directory is trusted', () => {
    const guard = guardRoot(root, { home, uid });
    assert.equal(guard.ok, true);
    assert.equal(guard.dev, fs.statSync(root).dev);
  });

  test('a folder that is not there is told apart from one that is refused', () => {
    const guard = guardRoot(path.join(home, 'nothing'), { home, uid });
    assert.deepEqual([guard.ok, guard.missing], [false, true]);
  });

  test('the home directory itself and anything outside it are refused', () => {
    assert.match(guardRoot(home, { home, uid }).why, /outside the home/);
    assert.match(guardRoot(path.join(outside, 'tool'), { home, uid }).why, /outside the home/);
  });

  test('a link is refused, as the root or anywhere on the way to it', () => {
    fs.symlinkSync(path.join(outside, 'tool'), path.join(home, 'linked'));
    assert.match(guardRoot(path.join(home, 'linked'), { home, uid }).why, /not a folder/);
    dir(home, 'real', 'inner');
    fs.symlinkSync(path.join(home, 'real'), path.join(home, 'alias'));
    assert.match(guardRoot(path.join(home, 'alias', 'inner'), { home, uid }).why, /link stands/);
  });

  test('a file and a folder of another user are refused', () => {
    assert.match(guardRoot(file(path.join(home, 'plain')), { home, uid }).why, /not a folder/);
    assert.match(guardRoot(root, { home, uid: uid + 1 }).why, /another user/);
  });
});

describe('guardItem and entriesOf', () => {
  const root = dir(home, 'items');
  const guard = { dev: fs.statSync(root).dev, uid };
  dir(root, 'scoped_dirAAAAAA');
  file(path.join(root, 'scoped_dirBBBBBB'));
  file(path.join(root, '1.2.3'));
  dir(outside, 'victim');
  fs.symlinkSync(path.join(outside, 'victim'), path.join(root, 'scoped_dirCCCCCC'));
  fs.symlinkSync(path.join(root, '1.2.3'), path.join(root, '1.2.4'));

  test('an entry must be of the wanted kind, and a link is of neither', () => {
    assert.ok(guardItem(root, 'scoped_dirAAAAAA', 'dir', guard));
    assert.equal(guardItem(root, 'scoped_dirBBBBBB', 'dir', guard), null);
    assert.equal(guardItem(root, 'scoped_dirCCCCCC', 'dir', guard), null);
    assert.ok(guardItem(root, '1.2.3', 'file', guard));
    assert.equal(guardItem(root, '1.2.4', 'file', guard), null);
    assert.equal(guardItem(root, 'scoped_dirAAAAAA', 'file', guard), null);
    assert.equal(guardItem(root, 'missing', 'dir', guard), null);
  });

  test('an entry of another user or on another device is no item', () => {
    assert.equal(guardItem(root, 'scoped_dirAAAAAA', 'dir', { ...guard, uid: uid + 1 }), null);
    assert.equal(
      guardItem(root, 'scoped_dirAAAAAA', 'dir', { ...guard, dev: guard.dev + 1 }),
      null,
    );
  });

  test('only names that fit the pattern are listed, in order', () => {
    dir(root, 'scoped_dirDDDDDD');
    dir(root, 'other');
    const found = entriesOf(root, /^scoped_dir[A-Za-z0-9]{6}$/, 'dir', guard);
    assert.deepEqual(
      found.map((entry) => entry.name),
      ['scoped_dirAAAAAA', 'scoped_dirDDDDDD'],
    );
    assert.equal(found[0].file, path.join(root, 'scoped_dirAAAAAA'));
    assert.deepEqual(entriesOf(path.join(root, 'none'), /./, 'dir', guard), []);
  });
});

describe('measure', () => {
  test('counts size, files and the newest write and read', () => {
    const top = dir(home, 'measured');
    const old = file(path.join(top, 'node_modules', 'a', 'index.js'), 'a'.repeat(5000));
    const fresh = file(path.join(top, 'package.json'), '{}');
    aged(old, 40, 35);
    aged(fresh, 2, 1);
    aged(path.join(top, 'node_modules', 'a'), 40);
    aged(path.join(top, 'node_modules'), 40);
    aged(top, 40);
    const all = measure(top);
    assert.equal(all.files, 2);
    assert.ok(all.bytes >= 5000);
    assert.equal(all.written, fs.statSync(fresh).mtimeMs);
    assert.equal(all.read, fs.statSync(fresh).atimeMs);
    assert.equal(all.foreign, false);
    const inner = measure(top, { readsUnder: path.join(top, 'node_modules') });
    assert.equal(inner.read, fs.statSync(old).atimeMs);
    assert.equal(inner.written, all.written);
  });

  test('a look does not change when the files were read', () => {
    const top = dir(home, 'untouched');
    const inside = file(path.join(top, 'node_modules', 'b.js'), 'b');
    aged(inside, 10);
    const before = fs.statSync(inside).atimeMs;
    measure(top);
    measure(top);
    assert.equal(fs.statSync(inside).atimeMs, before);
  });

  test('a link inside is counted as a link and not followed', () => {
    const top = dir(home, 'with-link');
    file(path.join(outside, 'big', 'data.bin'), 'z'.repeat(200_000));
    fs.symlinkSync(path.join(outside, 'big'), path.join(top, 'out'));
    const found = measure(top);
    assert.equal(found.files, 0);
    assert.ok(found.bytes < 100_000);
  });

  test('a single file is measured as itself', () => {
    const one = file(path.join(home, 'one.bin'), 'q'.repeat(3000));
    const found = measure(one);
    assert.equal(found.files, 1);
    assert.equal(found.written, fs.statSync(one).mtimeMs);
  });
});

describe('notesReads', () => {
  const table =
    (...lines) =>
    () =>
      lines.join('\n');
  const ROOT = '29 1 253:0 / / rw,relatime shared:1 - ext4 /dev/mapper/root rw,errors=remount-ro';

  test('a local filesystem without noatime notes reads', () => {
    assert.equal(notesReads('/data/u/.npm/_npx', table(ROOT)), true);
  });

  test('the longest mount point that holds the folder decides', () => {
    const data = '41 29 8:3 / /data rw,noatime shared:2 - ext4 /dev/sda3 rw';
    assert.equal(notesReads('/data/u/.npm/_npx', table(ROOT, data)), false);
    assert.equal(notesReads('/datawork/x', table(ROOT, data)), true);
    assert.equal(notesReads('/data', table(ROOT, data)), false);
  });

  test('a network, overlay or unknown filesystem does not count', () => {
    const nfs = '50 29 0:44 / /data rw,relatime shared:9 - nfs4 server:/data rw,vers=4.2';
    const overlay = '60 1 0:50 / / rw,relatime - overlay overlay rw,lowerdir=/a';
    assert.equal(notesReads('/data/u/.npm', table(ROOT, nfs)), false);
    assert.equal(notesReads('/data/u/.npm', table(overlay)), false);
  });

  test('a mount point with a blank in its name is read', () => {
    const blank = '70 29 8:5 / /data/my\\040disk rw,noatime - ext4 /dev/sdb1 rw';
    assert.equal(notesReads('/data/my disk/x', table(ROOT, blank)), false);
    assert.equal(notesReads('/data/my', table(ROOT, blank)), true);
  });

  test('no table means no', () => {
    const fails = () => {
      throw new Error('no /proc');
    };
    assert.equal(notesReads('/data/u', fails), false);
    assert.equal(notesReads('/data/u', table('')), false);
    assert.equal(
      notesReads('/data/u', () => null),
      false,
    );
  });
});

describe('tombstones', () => {
  test('the name carries the plan and is recognised later', () => {
    const tomb = tombOf('/c/scoped_dirAAAAAA', 'mi7q2k9x-a3c9e1');
    assert.equal(tomb, '/c/scoped_dirAAAAAA.ckit-trash-mi7q2k9x-a3c9e1');
    assert.equal(TOMB.test(tomb), true);
    assert.equal(TOMB.test('/c/scoped_dirAAAAAA'), false);
    assert.equal(TOMB.test('/c/x.ckit-trash-../../etc'), false);
  });
});

describe('quiet', () => {
  const now = Date.UTC(2026, 11, 3, 12);

  test('a write older than the threshold is quiet, a younger one is recent', () => {
    assert.equal(quiet(now - 25 * 3_600_000, 'written', 1, now), null);
    const young = quiet(now - 23 * 3_600_000, 'written', 1, now);
    assert.deepEqual([young.verdict, young.code], ['skip', 'recent']);
    assert.match(young.reason, /^written \d{4}-\d\d-\d\d \d\d:\d\d · unused from \d{4}-\d\d-\d\d/);
  });

  test('the day an item becomes unused is named, and the minute when that is later today', () => {
    // Local noon, so that the hour reads the same in every time zone the test runs in.
    const noon = new Date(2026, 11, 3, 12).getTime();
    const today = quiet(noon - 23 * 3_600_000, 'written', 1, noon).reason;
    assert.match(today, / · unused from 2026-12-03 13:00$/);
    assert.match(quiet(noon - 3_600_000, 'written', 30, noon).reason, / · unused from 2027-01-02$/);
  });

  test('a read or a start counts as one day younger than it looks', () => {
    assert.equal(quiet(now - 31 * DAY + 1, 'read', 30, now).code, 'recent');
    assert.equal(quiet(now - 31 * DAY, 'read', 30, now), null);
    assert.equal(quiet(now - 47 * 3_600_000, 'started', 1, now).code, 'recent');
    assert.equal(quiet(now - 49 * 3_600_000, 'started', 1, now), null);
    assert.equal(quiet(now - 15 * DAY, 'replaced', 14, now), null);
    assert.match(quiet(now - 13 * DAY, 'replaced', 14, now).reason, /^replaced /);
  });

  test('no date and a date in the future are not evidence', () => {
    assert.equal(quiet(0, 'written', 1, now).code, 'unknown');
    assert.equal(quiet(null, 'written', 1, now).code, 'unknown');
    assert.match(quiet(now + 60_000, 'written', 1, now).reason, /future/);
    assert.equal(quiet(now + 0.4, 'written', 1, now).code, 'recent');
  });
});

describe('items and their verdicts', () => {
  const root = dir(home, 'made');
  const folder = { name: 'scoped_dirEEEEEE', file: dir(root, 'scoped_dirEEEEEE') };
  folder.stat = fs.lstatSync(folder.file);
  const single = { name: '1.2.3', file: file(path.join(root, '1.2.3'), 'bin') };
  single.stat = fs.lstatSync(single.file);

  test('a folder is known by device and inode, a file also by size and time', () => {
    const made = makeItem('chrome-headless', folder, 'dir', { bytes: 7 });
    assert.deepEqual(made.stamp, {
      dev: folder.stat.dev,
      ino: folder.stat.ino,
      birthtimeMs: folder.stat.birthtimeMs,
    });
    assert.deepEqual(
      [made.category, made.path, made.kind, made.label, made.bytes, made.verdict],
      ['chrome-headless', folder.file, 'dir', 'scoped_dirEEEEEE', 7, 'clean'],
    );
    const stamp = makeItem('claude-versions', single, 'file', {}).stamp;
    assert.deepEqual(stamp, {
      dev: single.stat.dev,
      ino: single.stat.ino,
      birthtimeMs: single.stat.birthtimeMs,
      size: 3,
      mtimeMs: single.stat.mtimeMs,
    });
    assert.equal(sameStamp(stamp, { ...stamp }), true);
    assert.equal(sameStamp(stamp, { ...stamp, birthtimeMs: stamp.birthtimeMs + 1 }), false);
    assert.equal(sameStamp(stamp, made.stamp), false);
    assert.equal(sameStamp(made.stamp, JSON.parse(JSON.stringify(made.stamp))), true);
  });

  test('the first reason to keep an item decides', () => {
    const inUse = keep('in-use', 'pid 5 uses it');
    assert.equal(judge(null, false, undefined), CLEAN);
    assert.equal(judge(null, inUse, keep('recent', 'x')), inUse);
    assert.equal(
      judge(
        () => null,
        () => inUse,
      ),
      inUse,
    );
    let called = false;
    judge(inUse, () => (called = true));
    assert.equal(called, false);
  });

  test('a blocked group keeps every item listed, each with the reason', () => {
    const items = [
      makeItem('npx', folder, 'dir', {}),
      makeItem('npx', folder, 'dir', keep('kept', 'approved')),
    ];
    const blocked = group('npx', 'ckit cannot see', items);
    assert.equal(blocked.blocked, 'ckit cannot see');
    assert.deepEqual(
      blocked.items.map((item) => [item.verdict, item.code, item.reason]),
      [
        ['skip', 'unknown', 'ckit cannot see'],
        ['skip', 'kept', 'approved'],
      ],
    );
    const open = group('npx', null, items);
    assert.equal(open.blocked, null);
    assert.equal(open.items[0].verdict, 'clean');
  });

  test('words for counts and dates', () => {
    assert.equal(days(1), '1 day');
    assert.equal(days(14), '14 days');
    assert.equal(plural(2, 'copy', 'copies'), '2 copies');
    assert.equal(plural(1, 'copy', 'copies'), '1 copy');
    const noon = new Date(2026, 10, 5, 9, 7).getTime();
    assert.equal(dayOf(noon), '2026-11-05');
    assert.equal(minuteOf(noon), '2026-11-05 09:07');
  });
});
