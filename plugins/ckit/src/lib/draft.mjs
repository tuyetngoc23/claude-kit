// `ckit draft`: a change in several steps is made in copies outside the working tree and put
// into the files in one go, so that a server or another session never works on half of it.
import fs from 'node:fs';
import path from 'node:path';
import { draftDir, readDrafts } from './draft-call.mjs';
import { changedRanges, merge3 } from './ledger-merge.mjs';
import { handOverAll, holders, open } from './ledger.mjs';
import { baselineFile, onDisk, readManifest, recordChanges, saveBaseline } from './manifest.mjs';
import { activeOthers, foreignChanges, sharedWith } from './overlap.mjs';
import { canonical, ROOT } from './root.mjs';
import { ownPath } from './session-queue.mjs';

const EMPTY = Buffer.alloc(0);
export const LABELS = ['the file now', 'the file at the take', 'your draft'];
const MARKED = /^(?:<{7} the file now|>{7} your draft)\r?$/m;

const read = (file) => {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
};
const basePath = (id, name) => path.join(draftDir(id), 'base', name);
const baseOf = (id, entry) => (entry.base ? read(basePath(id, entry.base)) : EMPTY);
const inside = (dir) => {
  const rel = path.relative(ROOT, dir);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
};

// Writes beside `file`, so that the rename which puts it in place never crosses a file system.
function beside(file, content, mode = null) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.ckit-${process.pid}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temp, content);
  if (mode !== null) fs.chmodSync(temp, mode);
  return temp;
}

function save(id, index) {
  const file = path.join(draftDir(id), 'index.json');
  fs.renameSync(beside(file, `${JSON.stringify(index, null, 2)}\n`), file);
}

function keep(id, index, content) {
  const name = `b${index.n++}`;
  fs.mkdirSync(path.dirname(basePath(id, name)), { recursive: true });
  fs.writeFileSync(basePath(id, name), content);
  return name;
}

function forget(id, index, rel) {
  const entry = index.files[rel];
  const files = [entry.draft, `${entry.draft}.mine`, entry.base && basePath(id, entry.base)];
  for (const file of files.filter(Boolean)) fs.rmSync(file, { force: true });
  delete index.files[rel];
}

// Copies each file to a draft, below `to` or in ckit's state directory, and keeps what it
// held. All or nothing: `{ refused }`, or `{ taken: [{ rel, draft, fresh }] }`.
export function take(id, files, { to = null, cwd = process.cwd() } = {}) {
  if (!files.length) return { refused: 'name the files to take' };
  const home = to === null ? path.join(draftDir(id), 'files') : path.resolve(cwd, to);
  if (to !== null && inside(canonical(onDisk(home))))
    return {
      refused: `${to} lies inside this checkout, where a draft would be a file of the project. Name a folder outside it with --to, such as one in the scratchpad of the session.`,
    };
  const index = readDrafts(id);
  const found = [];
  for (const file of files) {
    const rel = ownPath(file, { cwd });
    if (!rel) return { refused: `${file} is not a file of this checkout` };
    const stat = fs.statSync(path.join(ROOT, rel), { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return { refused: `${rel} is not a regular file` };
    const draft = path.join(home, rel);
    if (index.files[rel])
      return {
        refused: `${rel} is taken already (draft: ${index.files[rel].draft}). Put it, or give it up first with \`ckit draft drop ${rel}\`.`,
      };
    if (stat && fs.existsSync(draft))
      return { refused: `${draft} exists already: name another folder with --to` };
    if (!found.some((entry) => entry.rel === rel)) found.push({ rel, draft, fresh: !stat });
  }
  for (const { rel, draft, fresh } of found) {
    fs.mkdirSync(path.dirname(draft), { recursive: true });
    const content = fresh ? null : fs.readFileSync(path.join(ROOT, rel));
    if (!fresh) fs.copyFileSync(path.join(ROOT, rel), draft);
    const base = fresh ? null : keep(id, index, content);
    index.files[rel] = { draft, base, tries: 0, at: Date.now() };
  }
  save(id, index);
  return { taken: found };
}

// What `put` would do with one draft: `how` is put, merged, same (the file holds it already),
// idle (the draft was not changed), conflict or refuse; `why` says what stands in the way.
function plan(id, rel, entry) {
  const [draft, base, real] = [read(entry.draft), baseOf(id, entry), read(path.join(ROOT, rel))];
  if (!base) return { rel, how: 'refuse', why: 'base' };
  if (!draft) return entry.base ? { rel, how: 'refuse', why: 'gone' } : { rel, how: 'idle' };
  if (MARKED.test(draft.toString('latin1'))) return { rel, how: 'refuse', why: 'marked' };
  if (entry.base && draft.equals(base)) return { rel, how: 'idle' };
  if (!real) {
    if (entry.base) return { rel, how: 'conflict', why: 'deleted', real };
    return { rel, how: 'put', content: draft, real };
  }
  if (real.equals(draft)) return { rel, how: 'same' };
  if (entry.base && real.equals(base)) return { rel, how: 'put', content: draft, real };
  const merged = merge3(real, base, draft, { labels: LABELS });
  if (merged.ok) return { rel, how: 'merged', content: merged.content, real, draft };
  const { why, content: marked = null, conflicts: places = 0 } = merged;
  return { rel, how: 'conflict', why, marked, places, real };
}

// The drafts of a session and what a put would do with each of them now.
export function status(id) {
  return Object.entries(readDrafts(id).files).map(([rel, entry]) => {
    const { how, why = null } = plan(id, rel, entry);
    return { rel, draft: entry.draft, how, why, fresh: !entry.base, tries: entry.tries };
  });
}

// The drafts a command names, or all of them: `{ rels }`, or `{ refused }`.
function pick(index, files, cwd) {
  if (!files.length) return { rels: Object.keys(index.files) };
  const rels = [];
  for (const file of files) {
    const rel = ownPath(file, { cwd });
    if (!rel || !index.files[rel])
      return { refused: `${file} has no draft (\`ckit draft status\` lists them)` };
    if (!rels.includes(rel)) rels.push(rel);
  }
  return { rels };
}

export function drop(id, files = [], { cwd = process.cwd() } = {}) {
  const index = readDrafts(id);
  const picked = pick(index, files, cwd);
  if (picked.refused) return picked;
  for (const rel of picked.rels) forget(id, index, rel);
  if (picked.rels.length) save(id, index);
  return { dropped: picked.rels };
}

const REFUSED = {
  base: (rel) =>
    `ckit no longer has what ${rel} held at the take, so it cannot tell your change from the changes of others. Drop the draft and take the file again.`,
  gone: (rel, { draft }) =>
    `the draft of ${rel} is gone (${draft}). Run \`ckit draft drop ${rel}\` and take the file again; to delete a file, delete it directly.`,
  marked: (rel, { draft }) =>
    `the draft of ${rel} still holds a place marked with both versions (${draft}). Settle each one and remove the marker lines, then put again.`,
};

// Whose changes a merge kept: who holds a part of the file by the ledger. Without one, the
// other sessions that recorded it, and such a record stays for hours after a commit.
function editors(id) {
  let others = [];
  try {
    others = activeOthers(id).map((name) => [name, new Set(readManifest(name))]);
  } catch {
    others = [];
  }
  const listed = (rel) => others.filter(([, files]) => files.has(rel)).map(([name]) => name);
  return (rel) => {
    try {
      return holders(rel)?.filter((name) => name !== id) ?? listed(rel);
    } catch {
      return listed(rel);
    }
  };
}

// What the session guard does around an edit, done here because no hook can read which files
// this command writes: the content from before is kept and the ledger hears of the change.
function before(id, rels) {
  for (const rel of rels) saveBaseline(id, rel);
  try {
    handOverAll(id, rels);
  } catch {
    // the ledger is an extra: without it `ckit stage` tells the parts apart less finely
  }
}

// Records the files for the session; returns a line for Claude about work of others in them.
function after(id, rels) {
  const known = new Set(readManifest(id));
  recordChanges(id, rels);
  const added = rels.filter((rel) => !known.has(rel));
  try {
    for (const { rel, owners, dirty } of sharedWith(id, added))
      if (dirty !== null) open(rel, id, dirty ? owners : [], baselineFile(id, rel));
    return added.length ? foreignChanges(id, added) : null;
  } catch {
    return null;
  }
}

// A place both changed: the draft becomes the file as it is with the rest of the session's
// changes applied and that place marked; the draft as it was is kept beside it.
function rebuild(id, index, { rel, marked, real }) {
  const entry = index.files[rel];
  entry.tries += 1;
  if (!marked) return;
  fs.copyFileSync(entry.draft, `${entry.draft}.mine`);
  fs.renameSync(beside(entry.draft, marked), entry.draft);
  const old = entry.base;
  entry.base = keep(id, index, real);
  if (old) fs.rmSync(basePath(id, old), { force: true });
}

// Writes every changed draft into its file, or none. `{ refused }`; `{ conflicts, of }` when
// a file changed where its draft changes it too; else `{ put, same, idle, note }`.
export function put(id, { files = [], cwd = process.cwd(), dryRun = false } = {}) {
  const index = readDrafts(id);
  const picked = pick(index, files, cwd);
  if (picked.refused) return picked;
  const plans = picked.rels.map((rel) => plan(id, rel, index.files[rel]));
  const stop = plans.find(({ how }) => how === 'refuse');
  if (stop) return { refused: REFUSED[stop.why](stop.rel, index.files[stop.rel]) };
  const by = editors(id);
  const idle = plans.filter(({ how }) => how === 'idle').map(({ rel }) => rel);
  const clash = plans.filter(({ how }) => how === 'conflict');
  if (clash.length) {
    const conflicts = clash.map(({ rel, why, places = 0 }) => {
      const { draft, tries } = index.files[rel];
      return { rel, why, places, by: by(rel), tries: tries + 1, draft };
    });
    if (!dryRun) {
      for (const found of clash) rebuild(id, index, found);
      save(id, index);
    }
    return { conflicts, of: plans.length - idle.length, dryRun };
  }
  const writes = plans.filter(({ how }) => how === 'put' || how === 'merged');
  const same = plans.filter(({ how }) => how === 'same').map(({ rel }) => rel);
  const done = writes.map(({ rel, how, content, draft }) =>
    how === 'merged'
      ? { rel, how, by: by(rel), lines: changedRanges(draft, content) }
      : { rel, how, by: [], lines: null },
  );
  if (dryRun) return { put: done, same, idle, note: null, dryRun };
  const rels = writes.map(({ rel }) => rel);
  before(id, rels);
  const temps = [];
  try {
    for (const { rel, content } of writes) {
      const target = path.join(ROOT, rel);
      const mode = fs.statSync(target, { throwIfNoEntry: false })?.mode ?? null;
      temps.push([beside(target, content, mode === null ? null : mode & 0o777), target]);
    }
    // The files were read a moment ago: a change made since would be lost under the rename.
    const moved = writes.find(({ rel, real }) => {
      const now = read(path.join(ROOT, rel));
      return real ? !now || !now.equals(real) : Boolean(now);
    });
    if (moved) throw new Error(`${moved.rel} changed while the drafts were being put`);
  } catch (error) {
    for (const [temp] of temps) fs.rmSync(temp, { force: true });
    return { refused: `${error.message}. Nothing was put: run \`ckit draft put\` again.` };
  }
  for (const [temp, target] of temps) fs.renameSync(temp, target);
  const note = after(id, rels);
  for (const rel of [...rels, ...same]) forget(id, index, rel);
  save(id, index);
  return { put: done, same, idle, note, dryRun };
}
