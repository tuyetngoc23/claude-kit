// Tells a session that a file it changes for the first time already held uncommitted changes of
// somebody else, so that it neither takes them for its own nor writes over them.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import {
  baselineFile,
  isSessionId,
  lastActivity,
  readAbsent,
  readManifest,
  ROOT,
  sessionDir,
  SESSIONS_DIR,
} from './manifest.mjs';
import { IN_GIT } from './root.mjs';

const ACTIVE_HOURS = 12;
const SHOWN = 3;

// Null, or one line for Claude. `rels` are the files this session records for the first time.
export function foreignChanges(id, rels, now = Date.now()) {
  const found = rels
    .slice(0, SHOWN)
    .map((rel) => [rel, ownersOf(id, rel, now)])
    .filter(([, owners]) => owners)
    .map(([rel, owners]) => `${rel} (${owners})`);
  if (!found.length) return null;
  return `session-guard: ${found.join(', ')} already had uncommitted changes when this session first changed ${found.length > 1 ? 'them' : 'it'}. Unless a command of this session made them, they are someone else's work: keep them, and tell the user where your change overlaps theirs.`;
}

// Null when the file was clean, or created by this session, at its first touch.
function ownersOf(id, rel, now) {
  if (readAbsent(id).has(rel)) return null;
  const dirty = dirtyBefore(id, rel);
  if (dirty === false) return null;
  const others = otherEditors(id, rel, now);
  if (others.length) return `changed by session ${others.join(', ')}`;
  return dirty ? 'by no recorded session: the user, or a session that ended' : null;
}

// Compares the content saved before the first change with HEAD; null when that cannot be told.
function dirtyBefore(id, rel) {
  const snapshot = baselineFile(id, rel);
  if (!IN_GIT || !fs.existsSync(snapshot)) return null;
  const committed = git(['rev-parse', '--verify', '--quiet', `HEAD:./${rel}`]);
  if (committed) return git(['hash-object', `--path=${rel}`, '--', snapshot]) !== committed;
  if (git(['rev-parse', '--verify', '--quiet', 'HEAD']) === null) return null;
  // A file git ignores is never committed, so it says nothing about anyone's pending work.
  return git(['check-ignore', '--quiet', '--', rel]) === null;
}

function git(args) {
  const run = spawnSync('git', ['-C', ROOT, ...args], {
    encoding: 'utf8',
    timeout: 3000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return run.status === 0 ? run.stdout.trim() : null;
}

function otherEditors(id, rel, now) {
  return activeOthers(id, now)
    .filter((name) => readManifest(name).includes(rel))
    .map((name) => name.slice(0, 8));
}

// The files among `rels` that other active sessions recorded too, as `id` records them for the
// first time: who they are, and whether the file held changes before (null: not known).
export function sharedWith(id, rels, now = Date.now()) {
  const others = activeOthers(id, now).map((name) => [name, new Set(readManifest(name))]);
  if (!IN_GIT || !others.length) return [];
  const absent = readAbsent(id);
  return rels.flatMap((rel) => {
    const owners = others.filter(([, files]) => files.has(rel)).map(([name]) => name);
    if (!owners.length) return [];
    // A file this session created anew where the last commit has one was deleted by another.
    const committed = () => git(['rev-parse', '--verify', '--quiet', `HEAD:./${rel}`]) !== null;
    return [{ rel, owners, dirty: absent.has(rel) ? committed() : dirtyBefore(id, rel) }];
  });
}

// The ids of the other sessions that recorded something in this checkout lately.
export function activeOthers(id, now = Date.now()) {
  const cutoff = now - ACTIVE_HOURS * 3_600_000;
  let names = [];
  try {
    names = fs.readdirSync(SESSIONS_DIR);
  } catch {
    return [];
  }
  return names.filter((name) => name !== id && lastActivity(sessionDir(name)) >= cutoff);
}

// What the other active sessions of this checkout recorded: `files` is all of it, `foreign` the
// part this session did not record as well. A git command of this session must not sweep that in.
export function otherSessions(id, now = Date.now()) {
  const own = new Set(isSessionId(id) ? readManifest(id) : []);
  return activeOthers(id, now)
    .map((name) => {
      const files = readManifest(name);
      return { name: name.slice(0, 8), files, foreign: files.filter((rel) => !own.has(rel)) };
    })
    .filter((session) => session.files.length);
}
