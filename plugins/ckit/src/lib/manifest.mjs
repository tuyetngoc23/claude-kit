import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, SESSIONS_DIR, STATE_DIR } from './root.mjs';

export { ROOT, SESSIONS_DIR };

const SESSION_ID = /^[\w-]{8,64}$/;
const MAX_BASELINE_BYTES = 5 * 1024 * 1024;
const SESSION_TTL_DAYS = 14;

export const isSessionId = (id) => typeof id === 'string' && SESSION_ID.test(id);
export const sessionDir = (id) => path.join(SESSIONS_DIR, id);
export const baselineFile = (id, rel) => path.join(sessionDir(id), 'base', rel);

export function readManifest(id) {
  return [...readList(path.join(sessionDir(id), 'files.txt'))];
}

export function readAbsent(id) {
  return readList(path.join(sessionDir(id), 'base-absent.txt'));
}

export function recordChanges(id, rels) {
  if (!rels.length) return;
  appendLines(path.join(sessionDir(id), 'files.txt'), rels);
}

// First touch wins: later calls keep the content the file had before this session changed it.
export function saveBaseline(id, rel) {
  const snapshot = baselineFile(id, rel);
  if (fs.existsSync(snapshot) || readAbsent(id).has(rel)) return;
  const stat = statOrNull(path.join(ROOT, rel));
  if (!stat) return appendLines(path.join(sessionDir(id), 'base-absent.txt'), [rel]);
  if (!stat.isFile() || stat.size > MAX_BASELINE_BYTES) return;
  fs.mkdirSync(path.dirname(snapshot), { recursive: true });
  try {
    fs.copyFileSync(path.join(ROOT, rel), snapshot, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

// The same for a change that was only seen afterwards: `source` is a file with the content from
// before it, or null when the file did not exist then.
export function saveBaselineFrom(id, rel, source) {
  const snapshot = baselineFile(id, rel);
  if (fs.existsSync(snapshot) || readAbsent(id).has(rel)) return;
  if (source === null) return appendLines(path.join(sessionDir(id), 'base-absent.txt'), [rel]);
  fs.mkdirSync(path.dirname(snapshot), { recursive: true });
  try {
    fs.copyFileSync(source, snapshot, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

export function pruneSessions(maxAgeDays = SESSION_TTL_DAYS) {
  const cutoff = Date.now() - maxAgeDays * 86_400_000;
  let entries = [];
  try {
    entries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const dir = path.join(SESSIONS_DIR, entry.name);
    if (entry.isDirectory() && lastActivity(dir) < cutoff) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

// Returns a repo-relative POSIX path, or null for files outside the repo or inside ckit's state dir.
// On macOS accented letters are composed, as git names files there whatever the disk holds.
export function toRepoPath(file, { root = ROOT, cwd = root } = {}) {
  if (typeof file !== 'string' || !file.trim()) return null;
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(root);
  const api = windows ? path.win32 : path.posix;
  const input = windows ? file.replace(/^\/([A-Za-z])\//, '$1:/') : file;
  const absolute = api.resolve(cwd, input);
  const resolved = windows ? absolute : onDisk(absolute);
  const rel = api.relative(root, resolved);
  if (!rel || rel.startsWith('..') || api.isAbsolute(rel)) return null;
  const spelled = rel.split(api.sep).join('/');
  const posix = process.platform === 'darwin' ? nameInGit(spelled, absolute, root) : spelled;
  return isStatePath(posix, root, api) ? null : posix;
}

// A file whose letter case changed on the disk alone keeps its old name in git, and these paths
// are compared with git's lists. Asked only where the path is typed unlike the disk has it.
function nameInGit(spelled, typed, root) {
  const rel = spelled.normalize('NFC');
  const tail = typed.normalize('NFC').split('/').slice(-rel.split('/').length).join('/');
  if (tail === rel || folded(tail) !== folded(rel)) return rel;
  const args = ['-C', root, 'ls-files', '-z', '--', `:(icase,literal)${rel}`];
  const run = spawnSync('git', args, { encoding: 'utf8', timeout: 3000 });
  const names = (run.stdout ?? '').split('\0');
  return names.find((name) => folded(name) === folded(rel)) ?? rel;
}

function isStatePath(posix, root, api) {
  const stateRel = api.relative(root, STATE_DIR).split(api.sep).join('/');
  if (!stateRel || stateRel.startsWith('..') || api.isAbsolute(stateRel)) return false;
  return posix === stateRel || posix.startsWith(`${stateRel}/`);
}

const folded = (text) => text.normalize('NFC').toLowerCase();

// The path as the disk has it: links on the way are followed, and where another spelling opens
// the same file (macOS), the file's own name counts. A link at the end stays itself.
export function onDisk(file) {
  const parent = path.dirname(file);
  if (parent === file) return file;
  let place;
  try {
    place = path.join(fs.realpathSync.native(parent), path.basename(file));
  } catch {
    // A folder that is still to be made lies below one that is there.
    return path.join(onDisk(parent), path.basename(file));
  }
  try {
    const real = fs.realpathSync.native(place);
    // A file with several hard links may answer with the name of another one.
    const same = !fs.lstatSync(place).isSymbolicLink() && folded(real) === folded(place);
    return same ? real : place;
  } catch {
    return place;
  }
}

function statOrNull(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function readList(file) {
  try {
    return new Set(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean));
  } catch {
    return new Set();
  }
}

function appendLines(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, lines.map((line) => `${line}\n`).join(''));
}

export function lastActivity(dir) {
  let latest = 0;
  for (const name of ['.', 'files.txt', 'base-absent.txt']) {
    latest = Math.max(latest, statOrNull(path.join(dir, name))?.mtimeMs ?? 0);
  }
  return latest;
}
