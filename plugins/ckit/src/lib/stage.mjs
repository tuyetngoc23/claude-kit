// `ckit stage`: puts into the index what one session changed and nothing of another session, so
// that the commit after it carries that session's work alone. The working tree is not touched.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitFacts } from './git-facts.mjs';
import { dirtyAmong, entriesOf, hashFile } from './ledger-merge.mjs';
import { noteStage, noteStaged, onlyPart, settle, stageNote, stillStaged } from './ledger.mjs';
import { readManifest, toRepoPath } from './manifest.mjs';
import { activeOthers } from './overlap.mjs';
import { IN_GIT, QUEUE_DIR, ROOT } from './root.mjs';
import { gitLiteral } from './session-queue-git.mjs';

const LOCK = path.join(QUEUE_DIR, 'stage.lock');
const LOCK_MS = 10 * 60_000;
const GIT_MS = 30_000;
const REGULAR = new Set(['100644', '100755']);
const BUSY = { rebase: 'rebase', merge: 'merge', pick: 'cherry-pick', revert: 'revert' };
const short = (id) => id.slice(0, 8);
const refused = (reason) => ({ refused: reason });
const names = (out) => out.split('\0').filter(Boolean);

// What stands in the way of telling a session's part of a file from another's.
export const WHY = {
  conflict: (who) =>
    `its changes touch lines that ${who} changed too, so the two parts cannot be told apart`,
  joint: (who) => `a part of it was changed by this session and ${who} together`,
  lost: () => 'the copy from before one of its changes is gone or was too large to keep',
  binary: () => 'it is a binary file',
  large: () => 'it is larger than 5 MB',
  git: () => 'git could not work out the part',
  special: () => 'it is not a regular file',
  gone: (who) => `it was deleted while it held changes of ${who}`,
  theirs: (who) => `${who} changed it, not this session`,
  unrecorded: () =>
    'it is not recorded as changed by this session; if it is yours, stage it with `git add`',
};

function write(args) {
  const run = spawnSync('git', ['-C', ROOT, '--literal-pathspecs', ...args], {
    encoding: 'utf8',
    timeout: GIT_MS,
  });
  return run.status === 0;
}

// Null when the lock was taken, else the pid of the `ckit stage` that holds it.
function takeLock() {
  fs.mkdirSync(QUEUE_DIR, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      return null;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const holder = lockHolder();
    if (holder) return holder;
    fs.rmSync(LOCK, { force: true });
  }
  return lockHolder() ?? -1;
}

// A lock whose process is gone, or that is older than any run takes, is left over.
function lockHolder() {
  try {
    const pid = Number(fs.readFileSync(LOCK, 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (Date.now() - fs.statSync(LOCK).mtimeMs > LOCK_MS) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

// Stages the changes of session `id`: all of them, or those below `files`. Returns
// `{ refused }`, or what became of each file: `whole`, `part`, `left` out and `none` of its own.
export function stage(id, { files = [], dryRun = false, withStaged = false, cwd } = {}) {
  if (!IN_GIT) return refused(`${ROOT} is not the top level of a git repository`);
  const busy = gitFacts(ROOT).operation();
  const doing = Object.keys(BUSY).find((name) => busy[name]);
  if (doing) return refused(`git is in the middle of a ${BUSY[doing]}: finish or abort it first`);
  if (dryRun) return collect(id, { files, withStaged, cwd, dryRun });
  const holder = takeLock();
  if (holder)
    return refused(
      `another \`ckit stage\` runs here (pid ${holder}); run it again when that one is done`,
    );
  try {
    return collect(id, { files, withStaged, cwd, dryRun });
  } finally {
    fs.rmSync(LOCK, { force: true });
  }
}

function collect(id, { files, withStaged, cwd = process.cwd(), dryRun }) {
  const note = stageNote();
  const theirs = note && note.by !== id ? stillStaged(note) : [];
  if (theirs.length && !withStaged)
    return refused(
      `session ${short(note.by)} staged ${theirs.length} file(s) with \`ckit stage\` and has not committed them yet (${theirs.slice(0, 3).join(', ')}${theirs.length > 3 ? ', …' : ''}). Run \`ckit stage\` again after its commit.`,
    );
  const recorded = new Set(readManifest(id));
  // The repository itself as a path stands for all of it, as no path does.
  const below = files.filter((file) => path.resolve(cwd, file) !== ROOT);
  const asked = below.map((file) => toRepoPath(file, { cwd }));
  const outside = below.filter((_, index) => !asked[index]);
  if (outside.length) return refused(`not a path in this repository: ${outside.join(', ')}`);
  const all = !files.length || below.length < files.length;
  const found = dirtyAmong(ROOT, all ? [...recorded] : asked);
  const dirty = found && [...found].sort();
  const stagedNow = gitLiteral(
    ROOT,
    ['diff', '--cached', '--name-only', '-z', '--no-renames'],
    GIT_MS,
  );
  const index = dirty && entriesOf(ROOT, [...new Set([...names(stagedNow.out), ...dirty])]);
  if (!dirty || stagedNow.status !== 0 || !index) return refused('git did not answer');

  const own = note?.by === id ? note.files : {};
  const taking = new Set(dirty.filter((rel) => recorded.has(rel)));
  const foreign = names(stagedNow.out).filter(
    (rel) => !taking.has(rel) && (index.get(rel)?.blob ?? '') !== own[rel],
  );
  if (foreign.length && !withStaged)
    return refused(
      `the index already holds changes that this session did not stage: ${foreign.slice(0, 5).join(', ')}${foreign.length > 5 ? `, +${foreign.length - 5} more` : ''}. Commit or unstage them first (\`git restore --staged -- <files>\`), or pass --with-staged to commit them along.`,
    );

  const peers = activeOthers(id).map((name) => [name, new Set(readManifest(name))]);
  const listedBy = (rel) => peers.filter(([, seen]) => seen.has(rel)).map(([name]) => name);
  const result = { whole: [], part: [], left: [], none: [], stray: [], dryRun };
  // What a script or the user changed passes no hook: no stage takes it, so it is named.
  if (all) {
    const unknown = (rel) => !recorded.has(rel) && !listedBy(rel).length;
    result.stray = [...(dirtyAmong(ROOT, ['.']) ?? [])].filter(unknown).sort();
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-stage-'));
  const partBlobs = {};
  try {
    for (const rel of dirty) {
      const leave = (why, others = []) =>
        result.left.push({ rel, why, others, named: asked.includes(rel) });
      if (!recorded.has(rel)) {
        const others = listedBy(rel);
        leave(others.length ? 'theirs' : 'unrecorded', others);
        continue;
      }
      const split = partOf(rel, id);
      if (!split.ok) leave(split.why, split.others);
      else if (split.nothing) result.none.push(rel);
      else if (split.whole) {
        if (dryRun || write(['add', '-A', '--', rel]))
          result.whole.push({ rel, also: split.unrecorded ? listedBy(rel) : [] });
        else leave('git');
      } else {
        const blob = stagePart(rel, id, split, { index, scratch, dryRun });
        if (blob.why) leave(blob.why, split.others);
        else {
          result.part.push({ rel, others: split.others });
          partBlobs[rel] = blob.name;
        }
      }
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  if (!dryRun) remember(id, note, result, partBlobs);
  return result;
}

// A file without a ledger, or with a change nobody was seen making, has one owner as far as
// ckit saw: it is staged as a whole.
function partOf(rel, id) {
  try {
    const split = onlyPart(rel, id, settle(rel));
    return split.why === 'none' ? { ok: true, whole: true, unrecorded: true } : split;
  } catch {
    return { ok: false, why: 'git' };
  }
}

// Writes the session's part as an object and points the index at it. The mode stays the one
// the index has; a file the index does not know gets it from the working tree.
function stagePart(rel, id, split, { index, scratch, dryRun }) {
  const file = path.join(ROOT, rel);
  const known = index.get(rel)?.mode;
  if (!fs.existsSync(file)) return { why: 'gone' };
  if (known ? !REGULAR.has(known) : !fs.statSync(file).isFile()) return { why: 'special' };
  const copy = path.join(scratch, 'part');
  fs.writeFileSync(copy, split.content);
  const name = hashFile(ROOT, rel, copy, { write: !dryRun });
  if (!name) return { why: 'git' };
  if (dryRun) return { name };
  const mode = known ?? (fs.statSync(file).mode & 0o111 ? '100755' : '100644');
  if (!write(['update-index', '--add', '--cacheinfo', `${mode},${name},${rel}`]))
    return { why: 'git' };
  const before = settle(rel)?.staged?.[id];
  const same = before?.blob === name && before.parts.join() === split.parts.join();
  if (!same) noteStaged(rel, id, { blob: name, parts: split.parts, current: split.current });
  return { name };
}

// Keeps what this run and the earlier runs of the session put into the index, so that the next
// run and the other session's can tell it from what somebody else staged.
function remember(id, note, result, partBlobs) {
  const whole = result.whole.map((entry) => entry.rel);
  const index = entriesOf(ROOT, whole) ?? new Map();
  const kept = note?.by === id ? stillStaged(note).map((rel) => [rel, note.files[rel]]) : [];
  const files = { ...Object.fromEntries(kept), ...partBlobs };
  for (const rel of whole) files[rel] = index.get(rel)?.blob ?? '';
  if (Object.keys(files).length || note?.by === id) noteStage(id, files);
}

export const describe = (why, others) => {
  const who = others.length ? `session ${[...new Set(others.map(short))].join(', ')}` : 'another';
  return (WHY[why] ?? WHY.git)(who);
};
