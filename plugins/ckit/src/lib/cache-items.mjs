// What an item of `ckit cache` is: which folders may be searched for leftovers, which entries of
// them count, how one is measured and how its verdict reads. Items come from listing, never from a file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isIn } from './cache-procs.mjs';
import { dirSize, list } from './installs.mjs';
import { PROC } from './procfs.mjs';
import { canonical, isUnderRoot } from './root.mjs';

export const DAY_MS = 86_400_000;
// A file written this very moment may carry a time a fraction ahead of the clock that is asked.
const CLOCK_SLACK_MS = 2000;
// The name a folder gets right before it is removed, so that an interrupted removal leaves no
// half-empty folder under the name its owner looks for.
export const TOMB = /\.ckit-trash-[a-z0-9]+-[a-f0-9]{6}$/;
export const tombOf = (file, planId) => `${file}.ckit-trash-${planId}`;

// Filesystems that note when a file is read, unless they are mounted with `noatime`.
const NOTES_READS = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'f2fs', 'tmpfs']);
const OCTAL = /\\([0-7]{3})/g;
const SIGN = { written: 'written', read: 'read', started: 'last started', replaced: 'replaced' };

export const ownUid = () => process.getuid?.() ?? null;
export const realHome = () => canonical(os.homedir());
export const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;
export const days = (count) => plural(count, 'day');

const two = (number) => String(number).padStart(2, '0');
export function dayOf(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}
export const minuteOf = (ms) =>
  `${dayOf(ms)} ${two(new Date(ms).getHours())}:${two(new Date(ms).getMinutes())}`;

function lstat(file) {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

// A root is trusted when it is a real folder of this user inside the home directory and no link
// stands anywhere on the way to it. `missing` tells a root that is simply not there.
export function guardRoot(root, { home = realHome(), uid = ownUid() } = {}) {
  const stat = lstat(root);
  if (!stat) return { ok: false, missing: true, why: 'it is not there' };
  if (!stat.isDirectory()) return { ok: false, why: 'it is not a folder' };
  if (canonical(root) !== root) return { ok: false, why: 'a link stands on the way to it' };
  if (!isUnderRoot(root, home)) return { ok: false, why: 'it lies outside the home directory' };
  if (uid != null && stat.uid !== uid) return { ok: false, why: 'it belongs to another user' };
  return { ok: true, dev: stat.dev };
}

// One entry of a trusted root: a real file or folder of this user on the same device. A link
// is neither, so nothing is ever reached through one.
export function guardItem(root, name, kind, { dev, uid = ownUid() }) {
  const stat = lstat(path.join(root, name));
  if (!stat || (kind === 'dir' ? !stat.isDirectory() : !stat.isFile())) return null;
  if (uid != null && stat.uid !== uid) return null;
  return stat.dev === dev ? stat : null;
}

// The entries of a trusted root whose names fit, each with what `lstat` says about it.
export function entriesOf(root, pattern, kind, guard) {
  return list(root)
    .filter((name) => pattern.test(name))
    .sort()
    .map((name) => ({
      name,
      file: path.join(root, name),
      stat: guardItem(root, name, kind, guard),
    }))
    .filter((entry) => entry.stat);
}

// Size as `du` counts it, the newest write and the newest read of a file, from one walk that
// opens no file: looking at a folder must not count as using it.
export function measure(target, { readsUnder = null } = {}) {
  const found = { bytes: 0, files: 0, written: 0, read: 0, foreign: false };
  let dev = null;
  found.bytes = dirSize(target, (stat, file) => {
    dev ??= stat.dev;
    if (stat.dev !== dev) found.foreign = true;
    found.written = Math.max(found.written, stat.mtimeMs);
    if (!stat.isFile()) return;
    found.files += 1;
    if (!readsUnder || isIn(file, readsUnder)) found.read = Math.max(found.read, stat.atimeMs);
  });
  return found;
}

const plain = (text) => text.replace(OCTAL, (_, code) => String.fromCharCode(parseInt(code, 8)));

function mountOf(dir, table) {
  let best = null;
  for (const line of table.split('\n')) {
    const [left, right] = line.split(' - ');
    const fields = left.split(' ');
    if (!right || fields.length < 6) continue;
    const point = plain(fields[4]);
    if (point !== '/' && !isIn(dir, point)) continue;
    if (!best || point.length >= best.point.length)
      best = { point, options: fields[5].split(','), type: right.split(' ')[0] };
  }
  return best;
}

// Whether the filesystem that holds `dir` notes when a file is read. Anything but a local
// filesystem of Linux mounted without `noatime`, and no answer at all, is taken as a no.
export function notesReads(dir, read = () => fs.readFileSync(`${PROC}/self/mountinfo`, 'utf8')) {
  let table;
  try {
    table = read();
  } catch {
    return false;
  }
  const mount = mountOf(dir, String(table ?? ''));
  return Boolean(mount) && NOTES_READS.has(mount.type) && !mount.options.includes('noatime');
}

export const CLEAN = { verdict: 'clean', code: null, reason: null };
// Why an item stays: `in-use`, `recent`, `kept`, or `unknown` when ckit cannot tell.
export const keep = (code, reason) => ({ verdict: 'skip', code, reason });

// Null when the last sign of use is older than the threshold. A filesystem notes a read at most
// once a day, so a sign that is a read or a start counts as one day younger than it looks.
export function quiet(lastUse, sign, daysWanted, now) {
  if (!(lastUse > 0)) return keep('unknown', 'ckit cannot tell when it was last used');
  if (lastUse > now + CLOCK_SLACK_MS)
    return keep('unknown', 'its files carry a date in the future');
  const lag = sign === 'read' || sign === 'started' ? DAY_MS : 0;
  const from = lastUse + daysWanted * DAY_MS + lag;
  if (from <= now) return null;
  // Later today: the day alone would read as if it were unused already.
  const due = dayOf(from) === dayOf(now) ? minuteOf(from) : dayOf(from);
  const reason = `${SIGN[sign]} ${minuteOf(lastUse)} · unused from ${due}`;
  return { ...keep('recent', reason), from };
}

// What tells an item from another one under the same name. A filesystem gives the inode of a
// removed folder to the next one made, so the time of creation is part of it.
export function stampOf(stat, kind) {
  const stamp = { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs };
  return kind === 'file' ? { ...stamp, size: stat.size, mtimeMs: stat.mtimeMs } : stamp;
}
export const sameStamp = (a, b) =>
  ['dev', 'ino', 'birthtimeMs', 'size', 'mtimeMs'].every(
    (key) => (a?.[key] ?? null) === (b?.[key] ?? null),
  );

export function makeItem(category, entry, kind, fields) {
  return {
    category,
    path: entry.file,
    kind,
    label: entry.name,
    bytes: 0,
    stamp: stampOf(entry.stat, kind),
    lastUse: null,
    sign: null,
    ...CLEAN,
    ...fields,
  };
}

// The first reason to keep an item decides; `checks` are tried in order and may be functions.
export function judge(...checks) {
  for (const check of checks) {
    const found = typeof check === 'function' ? check() : check;
    if (found) return found;
  }
  return CLEAN;
}

// A group that may not be cleaned as a whole keeps its items listed, each with that reason.
// `notes` say what else the reader should know, such as a folder that was left out.
export function group(category, blocked, items, notes = []) {
  const all = blocked
    ? items.map((item) =>
        item.verdict === 'clean' ? { ...item, ...keep('unknown', blocked) } : item,
      )
    : items;
  return { category, blocked: blocked || null, items: all, notes };
}
