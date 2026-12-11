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
  turnOf,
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
// A command that took less than SHORT_MS, and less than one part in SHORT_SHARE of what the
// command of another session beside it has run so far, made its changes itself. See `shares`.
const SHORT_MS = 10_000;
const SHORT_SHARE = 10;
// A watch older than this is of a command that ended without a word, not of one that still runs.
const RUNNING_MS = 2 * 3_600_000;
const MAX_NAMES = 300;
const NOTHING = Object.freeze({ rels: [], touched: [], files: [] });

export const watchFile = (toolUseId) => path.join(WATCH_DIR, `${toolUseId}.json`);
const copiesDir = (toolUseId) => path.join(WATCH_DIR, toolUseId);
// What commands that ended first left for the command of this call: the files they share with it.
const jointFile = (toolUseId) => path.join(WATCH_DIR, `${toolUseId}.joint`);
const callOf = (name) => name.slice(0, -'.json'.length);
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

// The words of a command line that may name a file, without quotes and a leading "./".
export function namesOf(line) {
  const words = String(line ?? '')
    .split(/[\s'"`;|&<>(){}=,]+/)
    .map((word) => word.replace(/^\.\//, ''))
    .filter((word) => word.length > 2 && word.length < 256 && !word.startsWith('-'));
  return [...new Set(words)].slice(0, MAX_NAMES);
}

// True when the line of the watched command names the file: its path, or its name alone.
const names = (watch, rel) =>
  (watch.names ?? []).some((name) =>
    name.includes('/')
      ? name === rel || name.endsWith(`/${rel}`) || rel.endsWith(`/${name}`)
      : name === path.posix.basename(rel),
  );

// Every watch in the folder as [the id of its call, what it noted].
function allWatches() {
  let entries = [];
  try {
    entries = fs.readdirSync(WATCH_DIR);
  } catch {
    return [];
  }
  const found = [];
  for (const name of entries.filter((entry) => entry.endsWith('.json'))) {
    try {
      found.push([callOf(name), JSON.parse(fs.readFileSync(path.join(WATCH_DIR, name), 'utf8'))]);
    } catch {
      continue;
    }
  }
  return found;
}

// The watches of commands of other sessions that still run, each with the id of its `call`. A
// session whose turn is over, or that waits for the user's answer, runs no command.
function running(self, queue) {
  const open = [];
  for (const [call, watch] of allWatches()) {
    if (watch.id === self.id || !watch.dirty || Date.now() - watch.at > RUNNING_MS) continue;
    const ticket = queue.find((entry) => entry.seq === watch.seq);
    const turn = ticket ? turnOf(ticket) : null;
    if (turn?.state === 'open' && turn.status?.status !== 'waiting') open.push({ ...watch, call });
  }
  return open;
}

// Before the command: `seq` is the session's ticket, `line` the command, `agent` its thread,
// `asked` that it runs on the user's yes. A `wide` one gets a mark only. False: nothing noted.
export function openWatch(toolUseId, about = {}) {
  const { sessionId, seq = null, wide = false, line = '', agent = null } = about;
  if (!WATCH_ID.test(toolUseId ?? '') || !isSessionId(sessionId)) return false;
  fs.mkdirSync(WATCH_DIR, { recursive: true, mode: 0o700 });
  sweep();
  const watch = { v: 1, id: sessionId, seq, at: Date.now(), agent };
  if (about.asked) watch.asked = true;
  if (wide) return save(toolUseId, { ...watch, wide: true });
  watch.names = namesOf(line);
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

// Whose a file is that changed while a command of another session ran too: of the line that
// names it, else of this command when it was short beside the other, else of both (`shared`).
function shares(watch, rels, dirtyNow, queue) {
  const others = running(watch, queue);
  const shared = new Map();
  if (!others.length) return { kept: rels, shared };
  const ranMs = Date.now() - watch.at;
  const short = (other) => ranMs < SHORT_MS && ranMs * SHORT_SHARE < Date.now() - other.at;
  const kept = [];
  for (const rel of rels) {
    const beside = others.filter((other) =>
      rel in other.dirty ? differs(rel, other.dirty[rel]) : dirtyNow.has(rel),
    );
    const here = names(watch, rel);
    // Named on the line of the other command alone: that one records the file when it ends.
    if (!here && beside.some((other) => names(other, rel))) continue;
    kept.push(rel);
    const both = beside.filter((other) => here === names(other, rel) && !short(other));
    if (!both.length) continue;
    shared.set(rel, [...new Set(both.map((other) => other.id))]);
    for (const other of both)
      fs.appendFileSync(jointFile(other.call), `${JSON.stringify({ rel, with: watch.id })}\n`);
  }
  return { kept, shared };
}

// The files that commands which ended first share with the command of this call, each with
// the sessions of those commands.
function takeJoint(toolUseId) {
  const found = new Map();
  let lines = [];
  try {
    lines = fs.readFileSync(jointFile(toolUseId), 'utf8').split('\n').filter(Boolean);
  } catch {
    return found;
  }
  fs.rmSync(jointFile(toolUseId), { force: true });
  for (const line of lines) {
    try {
      const { rel, with: id } = JSON.parse(line);
      if (typeof rel !== 'string' || !isSessionId(id)) continue;
      found.set(rel, [...new Set([...(found.get(rel) ?? []), id])]);
    } catch {
      continue;
    }
  }
  return found;
}

function compare(toolUseId, watch, joined) {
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
  // A file that a command which ended first shares with this one is recorded here as well.
  const later = changed.filter((rel) => joined.has(rel));
  const free = changed.filter(
    (rel) => !joined.has(rel) && !theirs.has(rel) && !passing.some((file) => overlaps(file, rel)),
  );
  const { kept, shared } = shares(watch, free, new Set(now), queue);
  const rels = [...kept, ...later];
  if (!rels.length) return NOTHING;
  // The sessions a file is shared with, and whether this command ended before theirs.
  const jointOf = (rel) => {
    if (shared.has(rel)) return { with: shared.get(rel), first: true };
    return joined.has(rel) ? { with: joined.get(rel), first: false } : null;
  };
  const own = new Set(readManifest(watch.id));
  const others = activeOthers(watch.id)
    .filter(isSessionId)
    .map((id) => ({ id, files: new Set(readManifest(id)) }));
  const touched = [];
  const files = rels.map((rel) => {
    const kept = rel in watch.copies;
    const copy = kept ? path.join(copiesDir(toolUseId), String(watch.copies[rel])) : null;
    return { rel, copy, wasDirty: rel in watch.dirty, joint: jointOf(rel) };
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

// After the command: `rels` it changed, `touched` those with uncommitted work of another
// session, `files` what each was (`copy` until `done()`, `wasDirty`, `joint`), `wide` its mark.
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
  const mine = watch.id === sessionId;
  try {
    const joined = takeJoint(toolUseId);
    if (mine && !watch.wide) return { ...compare(toolUseId, watch, joined), done };
    if (mine) endWide(watch);
  } catch {
    // What the watch cannot tell is left out: the files the policy read are recorded anyway.
  }
  done();
  return mine && watch.wide ? { ...none, wide: { asked: Boolean(watch.asked) } } : none;
}

// Takes away the watches of calls of this session that never came to their end: the user said
// no to one, or stopped it. `agent`: the thread of those calls; `keep`: the call that runs now.
export function dropWatches(sessionId, { agent = null, keep = null } = {}) {
  let dropped = 0;
  for (const [call, watch] of allWatches()) {
    if (call === keep || watch.id !== sessionId || (watch.agent ?? null) !== agent) continue;
    for (const left of [watchFile(call), jointFile(call), copiesDir(call)])
      fs.rmSync(left, { recursive: true, force: true });
    dropped++;
  }
  return dropped;
}
