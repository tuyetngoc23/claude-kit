// Who changed which part of a file that two sessions changed with no commit in between. A file
// gets a ledger when the second session comes to it; a file without one has a single owner.
import fs from 'node:fs';
import path from 'node:path';
import { gatedWait } from './gate.mjs';
import {
  blobContent,
  dirtyAmong,
  entriesOf,
  hashFile,
  headBlob,
  MAX_MERGE_BYTES,
  merge3,
} from './ledger-merge.mjs';
import { IN_GIT, QUEUE_DIR, ROOT, shortHash } from './root.mjs';

export const LEDGER_DIR = path.join(QUEUE_DIR, 'ledger');
// For `handOver`: before the change the file was as the last commit has it.
export const AS_COMMITTED = Symbol('as committed');
const STAGE_NOTE = path.join(QUEUE_DIR, 'stage.json');
const GATE = path.join(LEDGER_DIR, 'gate');
// A session is forgotten two weeks after its last change, and so is what it shared.
const KEEP_MS = 14 * 86_400_000;
const EMPTY = Buffer.alloc(0);
const dirOf = (rel) => path.join(LEDGER_DIR, shortHash(rel));
const recordFile = (rel) => path.join(dirOf(rel), 'record.json');
const working = (rel) => path.join(ROOT, rel);
const only = (part, id) => part.by.length === 1 && part.by[0] === id;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// `anchor` is the object the last commit held when the record was last looked at. `parts` are
// the changes in order, each `by` its sessions `from` one content `to` the next, the last open.
export function read(rel) {
  try {
    const record = JSON.parse(fs.readFileSync(recordFile(rel), 'utf8'));
    return record?.rel === rel && Array.isArray(record.parts) && record.parts.length
      ? record
      : null;
  } catch {
    return null;
  }
}

// A snapshot nothing points to any more goes with the write that dropped its part.
function write(record) {
  const dir = dirOf(record.rel);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = recordFile(record.rel);
  fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(record));
  fs.renameSync(`${file}.${process.pid}.tmp`, file);
  const used = new Set(record.parts.flatMap((part) => [part.from?.snap, part.to?.snap]));
  for (const name of fs.readdirSync(dir))
    if (/^s\d+$/.test(name) && !used.has(name)) fs.rmSync(path.join(dir, name), { force: true });
  return record;
}

// Only the reading and writing of a record happens in here: a gate held for long counts as dead.
function inGate(work) {
  fs.mkdirSync(LEDGER_DIR, { recursive: true, mode: 0o700 });
  const done = gatedWait(GATE, work);
  if (!done) throw new Error('the gate of the ledger stayed busy');
  return done.value;
}

function bytes(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    return error.code === 'ENOENT' ? EMPTY : null;
  }
}

// The content a part starts or ends with: an object of git, a copy kept beside the record, or
// the working file for the open part. Null when it was too large to keep or is gone.
function contentOf(rel, ref) {
  if (ref === null) return bytes(working(rel));
  if ('blob' in ref) return blobContent(ROOT, rel, ref.blob);
  if (!ref.snap) return null;
  try {
    return fs.readFileSync(path.join(dirOf(rel), ref.snap));
  } catch {
    return null;
  }
}

// Keeps `content` (a Buffer, or a file to copy) beside the record and returns how to find it.
function keep(record, content) {
  const source = Buffer.isBuffer(content) ? content : bytes(content);
  if (!source || source.length > MAX_MERGE_BYTES) return { none: source ? 'large' : 'unread' };
  const name = `s${record.n++}`;
  fs.mkdirSync(dirOf(record.rel), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dirOf(record.rel), name), source);
  return { snap: name };
}

const part = (record, by, from) => ({ n: record.n++, by, from, to: null });

// Opens the ledger of a file when a second session changes it. `owners`: whose uncommitted
// changes it held then (none: it was as committed); `before`: a file with that content.
export function open(rel, id, owners, before) {
  if (!IN_GIT || read(rel)) return null;
  const anchor = headBlob(ROOT, rel);
  if (anchor === undefined) return null;
  return inGate(() => {
    if (read(rel)) return null;
    const record = { v: 1, rel, anchor, n: 0, parts: [], staged: {} };
    const then = owners.length ? keep(record, before) : { blob: anchor };
    if (owners.length) record.parts.push({ ...part(record, owners, { blob: anchor }), to: then });
    record.parts.push(part(record, [id], then));
    return write(record);
  });
}

function committed(rel) {
  const head = headBlob(ROOT, rel);
  return head === undefined ? null : blobContent(ROOT, rel, head);
}

// Notes that `id` is about to change a file that has a ledger, or just did. `before` then
// says what it held: a file with that content, AS_COMMITTED, or null when nobody knows.
export function handOver(rel, id, { before = working(rel) } = {}) {
  const seen = read(rel);
  // Most calls come from the session that changed the file last: nothing to note.
  if (!seen || only(seen.parts.at(-1), id)) return seen;
  const now = before === AS_COMMITTED ? committed(rel) : before && bytes(before);
  return inGate(() => {
    const record = read(rel);
    if (!record) return null;
    // A part that changed nothing is what a call left behind that waited or never ran.
    while (now && record.parts.length > 1) {
      const start = contentOf(rel, record.parts.at(-1).from);
      if (!start || !start.equals(now)) break;
      record.parts.pop();
      record.parts.at(-1).to = null;
    }
    const last = record.parts.at(-1);
    // The part a commit of the whole file left behind has no owner: who comes next takes it.
    if (!last.by.length) last.by = [id];
    // Without the content from before, the change cannot be told from the part it was made in.
    else if (!now && !last.by.includes(id)) last.by = [...last.by, id];
    if (!now || only(last, id)) return write(record);
    const then = keep(record, now);
    last.to = then;
    record.parts.push(part(record, [id], then));
    return write(record);
  });
}

// For the hooks: `rels` are files that `id` is about to change, or changed just now: those
// are the keys of `before`, with what `handOver` takes. A file without a ledger costs one read.
export function handOverAll(id, rels, before = {}) {
  if (!IN_GIT || !fs.existsSync(LEDGER_DIR)) return;
  for (const rel of rels) {
    try {
      handOver(rel, id, rel in before ? { before: before[rel] } : {});
    } catch {
      continue;
    }
  }
}

// What a new commit means for a record. The whole stage of one session went in: its parts are
// done. The file as it was at a hand-over went in: so are the parts up to there.
function anchored(record, head) {
  const next = { ...record, anchor: head, staged: { ...record.staged } };
  const [id] = Object.entries(record.staged).find(([, staged]) => staged.blob === head) ?? [];
  if (id) {
    const done = new Set(record.staged[id].parts);
    next.parts = record.parts.filter((entry) => !done.has(entry.n));
    delete next.staged[id];
    return next;
  }
  for (let at = record.parts.length - 2; at >= 0; at--) {
    const chained = record.parts
      .slice(0, at + 1)
      .every((entry, index) => index === 0 || entry.from.snap === record.parts[index - 1].to.snap);
    const { snap } = record.parts[at].to ?? {};
    if (!chained || !snap || record.parts[0].from.blob !== record.anchor) continue;
    if (hashFile(ROOT, record.rel, path.join(dirOf(record.rel), snap)) !== head) continue;
    next.parts = record.parts.slice(at + 1);
    return next;
  }
  return next;
}

// The last commit holds all of the file: one open part is left, which nobody owns yet. The
// ledger stays, so that the next change of either session is told apart from its first line.
const rested = (record, head) => ({
  ...record,
  anchor: head,
  parts: [{ n: record.parts.at(-1).n, by: [], from: { blob: head }, to: null }],
  staged: {},
});

// Brings the ledger of a file in line with the last commit and returns it; null without one.
export function settle(rel) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const seen = read(rel);
    if (!seen || !IN_GIT) return seen;
    const head = headBlob(ROOT, rel);
    if (head === undefined) return seen;
    const current = fs.existsSync(working(rel)) ? hashFile(ROOT, rel, working(rel)) : '';
    // Null: git did not say what the working file comes to, so nothing is concluded from it.
    if (current === null || (current !== (head ?? '') && head === seen.anchor)) return seen;
    const moved = current === (head ?? '') ? null : anchored(seen, head);
    const next = moved?.parts.length ? moved : rested(seen, head);
    if (same(next, seen)) return seen;
    const done = inGate(() => {
      // Somebody wrote in the meantime: what was worked out here is about an older record.
      return same(read(rel), seen) ? write(next) : undefined;
    });
    if (done !== undefined) return done;
  }
  return read(rel);
}

const changes = (rel, entry) => {
  const [from, to] = [contentOf(rel, entry.from), contentOf(rel, entry.to)];
  return !from || !to || !from.equals(to);
};
const live = (rel, record) => record.parts.filter((entry) => changes(rel, entry));

// The sessions that still have changes of their own in the file; null without a ledger.
export function holders(rel, record = settle(rel)) {
  if (!record) return null;
  return [...new Set(live(rel, record).flatMap((entry) => entry.by))];
}

// Null without a ledger; else whether one of `sessions` still has changes of its own in it.
// A change that nobody was seen making counts for each of them.
export function stillHolds(rel, sessions) {
  const record = settle(rel);
  if (!record) return null;
  return live(rel, record).some(
    (entry) => !entry.by.length || entry.by.some((id) => sessions.includes(id)),
  );
}

// What the file would hold with the changes of `id` alone on top of the last commit. `whole`:
// nobody else has a part left. `nothing`: `id` has none. Not `ok`: `why` it cannot be told apart.
export function onlyPart(rel, id, record = settle(rel)) {
  if (!record) return { ok: false, why: 'none' };
  const left = live(rel, record);
  // A change that nobody was seen making: the ledger knows no more than a file without one.
  if (left.some((entry) => !entry.by.length)) return { ok: false, why: 'none' };
  const mine = left.filter((entry) => entry.by.includes(id));
  const others = [...new Set(left.flatMap((entry) => entry.by))].filter((name) => name !== id);
  const parts = mine.map((entry) => entry.n);
  if (!mine.length) return { ok: true, nothing: true, parts, others };
  if (!others.length) return { ok: true, whole: true, parts, others };
  if (mine.some((entry) => !only(entry, id))) return { ok: false, why: 'joint', others };
  let content = blobContent(ROOT, rel, record.anchor);
  let current = null;
  for (const entry of mine) {
    const [base, theirs] = [contentOf(rel, entry.from), contentOf(rel, entry.to)];
    if (!content || !base || !theirs) return { ok: false, why: 'lost', others };
    const merged = merge3(content, base, theirs);
    if (!merged.ok) return { ok: false, why: merged.why, others };
    content = merged.content;
    if (entry.to === null) current = theirs;
  }
  // `current` is the working file as it was read for the open part, when that part is theirs.
  return { ok: true, content, parts, others, current };
}

// Notes what `ckit stage` put into the index as the part of `id`. Their open part ends at
// `current`, the content it was read with: what they change from here on is not in that stage.
export function noteStaged(rel, id, { blob, parts, current = null }) {
  return inGate(() => {
    const record = read(rel);
    if (!record) return null;
    const last = record.parts.at(-1);
    if (current && only(last, id) && parts.includes(last.n)) {
      const then = keep(record, current);
      last.to = then;
      record.parts.push(part(record, [id], then));
    }
    record.staged = { ...record.staged, [id]: { blob, parts, at: Date.now() } };
    return write(record);
  });
}

// What `ckit stage` last put into the index and for whom: `{ by, at, files: { rel: blob } }`.
export function stageNote() {
  try {
    const note = JSON.parse(fs.readFileSync(STAGE_NOTE, 'utf8'));
    return typeof note?.by === 'string' && typeof note.files === 'object' ? note : null;
  } catch {
    return null;
  }
}

export function noteStage(by, files) {
  fs.mkdirSync(QUEUE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    `${STAGE_NOTE}.${process.pid}.tmp`,
    JSON.stringify({ by, at: Date.now(), files }),
  );
  fs.renameSync(`${STAGE_NOTE}.${process.pid}.tmp`, STAGE_NOTE);
}

// The files of a stage note that the index still holds as noted and no commit has taken. An
// empty name stands for a file the stage removes.
export function stillStaged(note) {
  const rels = Object.keys(note?.files ?? {});
  const [index, head] = [entriesOf(ROOT, rels), entriesOf(ROOT, rels, { head: true })];
  if (!index || !head) return [];
  return rels.filter(
    (rel) =>
      (index.get(rel)?.blob ?? '') === note.files[rel] &&
      (head.get(rel)?.blob ?? '') !== note.files[rel],
  );
}

// What a git command of `id` must not take in unasked: the files that hold changes of another
// session beside its own, and what another session staged for itself. Empty when unreadable.
export function sharesOf(id) {
  try {
    const note = stageNote();
    const staged = note && note.by !== id ? stillStaged(note) : [];
    const mixed = mixedFor(id);
    const mine = mixed.filter((entry) => entry.staged).map((entry) => entry.rel);
    const index = mine.length ? entriesOf(ROOT, mine) : null;
    return {
      mixed: mixed.map(({ rel, others, staged: blob }) => ({
        rel,
        others,
        staged: Boolean(blob) && index?.get(rel)?.blob === blob,
      })),
      staged: staged.length ? { by: note.by, files: staged } : null,
    };
  } catch {
    return { mixed: [], staged: null };
  }
}

// The files that have a ledger. One that nothing was written to for long is dropped here.
export function ledgerFiles(now = Date.now()) {
  let names = [];
  try {
    names = fs.readdirSync(LEDGER_DIR);
  } catch {
    return [];
  }
  const rels = [];
  for (const name of names) {
    try {
      const file = path.join(LEDGER_DIR, name, 'record.json');
      const fresh = now - fs.statSync(file).mtimeMs <= KEEP_MS;
      if (fresh) rels.push(JSON.parse(fs.readFileSync(file, 'utf8')).rel);
      else fs.rmSync(path.join(LEDGER_DIR, name), { recursive: true, force: true });
    } catch {
      continue;
    }
  }
  return rels.filter((rel) => typeof rel === 'string');
}

// The files in which a session other than `id` still has changes of its own, each with the
// object `ckit stage` put into the index for `id`, if it did.
export function mixedFor(id) {
  const found = [];
  // Only a file with uncommitted changes can hold a part of anybody.
  for (const rel of dirtyAmong(ROOT, ledgerFiles()) ?? []) {
    const record = settle(rel);
    const others = (holders(rel, record) ?? []).filter((name) => name !== id);
    if (others.length) found.push({ rel, others, staged: record.staged?.[id]?.blob ?? null });
  }
  return found;
}
