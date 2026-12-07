// What a shell command changed while two sessions share a directory. A script names no file
// on its line, so the changed files of the checkout are noted before it and compared after.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  baselineFile,
  isSessionId,
  readAbsent,
  readManifest,
  saveBaselineFrom,
  SESSIONS_DIR,
} from './manifest.mjs';
import { activeOthers } from './overlap.mjs';
import { IN_GIT, QUEUE_DIR, ROOT } from './root.mjs';
import { gitLiteral } from './session-queue-git.mjs';
import { claim, overlaps } from './session-queue-lanes.mjs';
import {
  changedSince,
  inGate,
  manifestSize,
  nestedCheckout,
  readQueue,
  rewrite,
} from './session-queue.mjs';

export const WATCH_DIR = path.join(QUEUE_DIR, 'watch');
const WATCH_ID = /^[\w-]{1,128}$/;
const STATUS = ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'];
// The hook around a command has seconds: a slow git or a huge list of changes is not watched.
const GIT_MS = 1500;
const MAX_DIRTY = 2000;
const MAX_HASH_BYTES = 5 * 1024 * 1024;
const MAX_READ_BYTES = 64 * 1024 * 1024;
const MAX_COPY_BYTES = 1024 * 1024;
const MAX_COPIES = 200;
const MAX_COPIES_BYTES = 16 * 1024 * 1024;
const STALE_MS = 24 * 3_600_000;
const NOTHING = Object.freeze({ rels: [], touched: [], files: [] });

export const watchFile = (toolUseId) => path.join(WATCH_DIR, `${toolUseId}.json`);
const copiesDir = (toolUseId) => path.join(WATCH_DIR, toolUseId);
const sha = (content) => createHash('sha1').update(content).digest('hex');

// The changed and untracked files of the checkout, or null when git gave no usable answer.
function dirtyFiles() {
  const answer = gitLiteral(ROOT, STATUS, GIT_MS);
  if (answer.status !== 0) return null;
  const files = answer.out
    .split('\0')
    .filter((record) => record.trim())
    .map((record) => record.slice(3));
  return files.length > MAX_DIRTY ? null : files;
}

// How long the list of changed files of every other session is: what one of them records
// after this moment is its own. A session that is not in the result has recorded nothing.
function listLengths(id) {
  let names = [];
  try {
    names = fs.readdirSync(SESSIONS_DIR);
  } catch {
    return {};
  }
  const others = names.filter((name) => name !== id && isSessionId(name));
  return Object.fromEntries(others.map((name) => [name, manifestSize(name)]));
}

// What a watch left behind when its command never ran or its hook was stopped.
function sweep() {
  let names = [];
  try {
    names = fs.readdirSync(WATCH_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    const entry = path.join(WATCH_DIR, name);
    try {
      if (Date.now() - fs.statSync(entry).mtimeMs > STALE_MS)
        fs.rmSync(entry, { recursive: true, force: true });
    } catch {
      continue;
    }
  }
}

function save(toolUseId, watch) {
  const file = watchFile(toolUseId);
  fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(watch));
  fs.renameSync(`${file}.${process.pid}.tmp`, file);
  return true;
}

// Before the command. `seq` is the ticket of the session; a `wide` command gets a mark only,
// which tells the end of the command that it ran alone. False when nothing could be noted.
export function openWatch(toolUseId, { sessionId, seq = null, wide = false } = {}) {
  if (!WATCH_ID.test(toolUseId ?? '') || !isSessionId(sessionId)) return false;
  fs.mkdirSync(WATCH_DIR, { recursive: true, mode: 0o700 });
  sweep();
  const watch = { v: 1, id: sessionId, seq, at: Date.now() };
  if (wide) return save(toolUseId, { ...watch, wide: true });
  if (!IN_GIT) return false;
  const others = activeOthers(sessionId).filter(isSessionId);
  // The lists are measured before the look at the files, so nothing falls between the two.
  watch.offsets = listLengths(sessionId);
  const dirty = dirtyFiles();
  if (!dirty) return false;
  const own = new Set(readManifest(sessionId));
  const theirs = new Set(others.flatMap((id) => readManifest(id)));
  const kept = { count: 0, bytes: 0, read: 0 };
  watch.dirty = {};
  watch.copies = {};
  for (const rel of dirty) {
    watch.dirty[rel] = 0;
    try {
      const file = path.join(ROOT, rel);
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      // The content from before is kept for every changed file that is not this session's alone.
      const keep =
        (!own.has(rel) || theirs.has(rel)) &&
        stat.size <= MAX_COPY_BYTES &&
        kept.count < MAX_COPIES &&
        kept.bytes + stat.size <= MAX_COPIES_BYTES;
      // Past the budget a file is known by its time and size alone.
      const hashed = stat.size <= MAX_HASH_BYTES && kept.read + stat.size <= MAX_READ_BYTES;
      const content = keep || hashed ? fs.readFileSync(file) : null;
      kept.read += content ? stat.size : 0;
      watch.dirty[rel] = [stat.mtimeMs, stat.size, content ? sha(content) : ''];
      if (!keep) continue;
      fs.mkdirSync(copiesDir(toolUseId), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(copiesDir(toolUseId), String(kept.count)), content);
      watch.copies[rel] = kept.count++;
      kept.bytes += stat.size;
    } catch {
      continue;
    }
  }
  return save(toolUseId, watch);
}

// True when the file is no longer what was noted: `was` is [mtime, size, hash], 0 for no file.
function differs(rel, was) {
  let stat = null;
  try {
    stat = fs.statSync(path.join(ROOT, rel));
  } catch {
    stat = null;
  }
  if (!stat?.isFile()) return was !== 0;
  if (was === 0) return true;
  const [mtimeMs, size, hash] = was;
  if (stat.size !== size) return true;
  if (stat.mtimeMs === mtimeMs) return false;
  // Written again with the same content is no change; without a hash the time has to do.
  return !hash || sha(fs.readFileSync(path.join(ROOT, rel))) !== hash;
}

// What the last commit holds of each file, in one run of git: a Buffer, or null for a file the
// commit does not have. A file git gave no answer for is left out.
function headContents(rels) {
  const found = new Map();
  const asked = rels.filter((rel) => !rel.includes('\n'));
  if (!asked.length) return found;
  const run = spawnSync('git', ['-C', ROOT, 'cat-file', '--batch'], {
    input: asked.map((rel) => `HEAD:./${rel}\n`).join(''),
    timeout: GIT_MS * 2,
    maxBuffer: MAX_READ_BYTES,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (run.error || run.status !== 0) return found;
  let at = 0;
  for (const rel of asked) {
    const end = run.stdout.indexOf(10, at);
    if (end < 0) break;
    const [, kind, size] = run.stdout.subarray(at, end).toString('utf8').split(' ');
    at = end + 1;
    if (kind !== 'blob') {
      // "<name> missing": a new file. Anything else is no file content.
      if (size === undefined) found.set(rel, null);
      else at += Number(size) + 1;
      continue;
    }
    found.set(rel, run.stdout.subarray(at, at + Number(size)));
    at += Number(size) + 1;
  }
  return found;
}

// The content from before the command becomes the session's baseline for a file it has none
// of: the copy made then, or the last commit for a file that was unchanged then.
function keepBaselines(id, files, scratch) {
  const absent = readAbsent(id);
  const open = files.filter(({ rel }) => !fs.existsSync(baselineFile(id, rel)) && !absent.has(rel));
  for (const { rel, copy } of open) if (copy) saveBaselineFrom(id, rel, copy);
  // Changed before by somebody and too large to keep: what it was is not known.
  const clean = open.filter(({ copy, wasDirty }) => !copy && !wasDirty).map(({ rel }) => rel);
  const head = headContents(clean);
  if (head.size) fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  for (const [rel, content] of head) {
    const file = path.join(scratch, 'head');
    if (content) fs.writeFileSync(file, content);
    saveBaselineFrom(id, rel, content ? file : null);
    fs.rmSync(file, { force: true });
  }
}

function endWide({ seq, id }) {
  inGate(() => {
    const mine = readQueue().find((ticket) => ticket.seq === seq);
    if (!mine?.data.wide || !mine.data.sessions.includes(id)) return;
    const data = { ...mine.data };
    delete data.wide;
    rewrite(mine, data, { keepTime: true });
  });
}

function compare(toolUseId, watch) {
  const now = dirtyFiles();
  if (!now) return NOTHING;
  const changed = [...new Set([...Object.keys(watch.dirty), ...now])].filter((rel) => {
    if (rel.endsWith('/') || nestedCheckout(rel)) return false;
    return rel in watch.dirty ? differs(rel, watch.dirty[rel]) : true;
  });
  if (!changed.length) return NOTHING;
  // What another session recorded in the meantime, or was let through for since, is its own.
  const since = Object.keys(listLengths(watch.id)).map((id) => [id, watch.offsets[id] ?? 0]);
  const theirs = new Set(changedSince(Object.fromEntries(since)));
  const queue = readQueue();
  const mine = queue.find((ticket) => ticket.seq === watch.seq) ?? null;
  const beside = queue.filter((ticket) => ticket.data.granted && ticket.seq !== watch.seq);
  const passing = beside.flatMap(({ data }) =>
    Object.entries(data.turn?.times ?? {}).flatMap(([file, at]) => (at >= watch.at ? [file] : [])),
  );
  const rels = changed.filter(
    (rel) => !theirs.has(rel) && !passing.some((file) => overlaps(file, rel)),
  );
  if (!rels.length) return NOTHING;
  const own = new Set(readManifest(watch.id));
  const others = activeOthers(watch.id)
    .filter(isSessionId)
    .map((id) => ({ id, files: new Set(readManifest(id)) }));
  const touched = [];
  const files = rels.map((rel) => {
    const kept = rel in watch.copies;
    const copy = kept ? path.join(copiesDir(toolUseId), String(watch.copies[rel])) : null;
    return { rel, copy, wasDirty: rel in watch.dirty };
  });
  keepBaselines(watch.id, files, copiesDir(toolUseId));
  for (const { rel, copy } of files) {
    const owners = others.filter((other) => other.files.has(rel)).map((other) => other.id);
    // A file that was changed before the command and that others recorded holds their work.
    if (watch.dirty[rel] && owners.length)
      touched.push({ rel, owners, copy, first: !own.has(rel) });
  }
  if (mine?.data.sessions.includes(watch.id)) claim({ seq: mine.seq }, rels);
  return { rels, touched, files };
}

// After the command: `rels` are the files it changed, `touched` those that held uncommitted
// work of another session, `files` what each was (`copy` lasts until `done()`, `wasDirty`).
export function closeWatch(toolUseId, sessionId) {
  const none = { ...NOTHING, done: () => {} };
  if (!WATCH_ID.test(toolUseId ?? '')) return none;
  const file = watchFile(toolUseId);
  const done = () => fs.rmSync(copiesDir(toolUseId), { recursive: true, force: true });
  let watch = null;
  try {
    watch = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return none;
  }
  fs.rmSync(file, { force: true });
  try {
    if (watch.id === sessionId && !watch.wide) return { ...compare(toolUseId, watch), done };
    if (watch.id === sessionId) endWide(watch);
  } catch {
    // What the watch cannot tell is left out: the files the policy read are recorded anyway.
  }
  done();
  return none;
}
