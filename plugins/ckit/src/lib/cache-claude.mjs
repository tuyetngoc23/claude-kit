// Where Claude Code keeps its files and how it says what is in use: its config directories, the
// registry of running sessions, the locks on its binaries, the list of installed plugins. Read only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { measure } from './cache-items.mjs';
import { claudeLike, envOf, stillRuns } from './cache-procs.mjs';
import { isPlainObject } from './config.mjs';
import { list } from './installs.mjs';
import { PROC } from './procfs.mjs';
import { canonical } from './root.mjs';
import { isAlive } from './scope.mjs';
import { isVersion } from './version.mjs';

const CONFIG_NAME = /^\.claude(-.+)?$/;
const LOCK = /^(\d+\.\d+\.\d+)(?:#\d+)?\.lock$/;
const DEFAULT_RETENTION_DAYS = 30;

const isDir = (dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
const isFile = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

// Fixed places under the home directory, or where an XDG variable moves them. A base is resolved
// first, so a link in the names appended to it is noticed later as a path that does not match.
export function claudePaths({
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
  uid = process.getuid?.() ?? 0,
} = {}) {
  const base = (name, ...fallback) =>
    canonical(path.isAbsolute(env[name] ?? '') ? env[name] : path.join(home, ...fallback));
  const caches =
    platform === 'darwin'
      ? canonical(path.join(home, 'Library', 'Caches'))
      : base('XDG_CACHE_HOME', '.cache');
  return {
    versions: path.join(base('XDG_DATA_HOME', '.local', 'share'), 'claude', 'versions'),
    locks: path.join(base('XDG_STATE_HOME', '.local', 'state'), 'claude', 'locks'),
    launcher: path.join(home, '.local', 'bin', 'claude'),
    logs: path.join(caches, 'claude-cli-nodejs'),
    temp: path.join(env.CLAUDE_CODE_TMPDIR || '/tmp', `claude-${uid}`),
    caches,
    configHome: base('XDG_CONFIG_HOME', '.config'),
  };
}

// Claude Code marks every registry file with the machine and the pid namespace it was written
// in. Null where ckit cannot name its own: there a pid is judged as one of this machine.
export function ownDomain(platform = process.platform) {
  if (platform !== 'linux') return null;
  try {
    const machine = fs.readFileSync('/etc/machine-id', 'utf8').trim();
    const space = fs.readlinkSync(`${PROC}/self/ns/pid`);
    return machine && space ? `linux:${machine}:${space}` : null;
  } catch {
    return null;
  }
}

// A file that is missing is told apart from one that cannot be read or parsed: only the first
// may be taken for "nothing recorded".
export function readStrict(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return error.code === 'ENOENT' ? { missing: true } : { damaged: true };
  }
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { damaged: true };
  }
}

// A directory in the home folder counts as a Claude config directory by what is in it: a clone
// of some repository named `.claude-…` has a `plugins` folder too.
const looksLikeConfig = (dir) =>
  isDir(path.join(dir, 'projects')) ||
  isDir(path.join(dir, 'sessions')) ||
  isFile(path.join(dir, 'plugins', 'installed_plugins.json'));

const expand = (dir, home) => (typeof dir === 'string' ? dir.replace(/^~(?=$|\/)/, home) : '');

// Every config directory ckit can find: the one of this session, the default, the ones in the
// home folder, the ones running sessions were started with, and `cache.configDirs`.
export function configDirs({
  env = process.env,
  home = os.homedir(),
  extra = [],
  snap = null,
  readEnv = envOf,
} = {}) {
  const found = new Map();
  const add = (dir, from) => {
    if (!dir || !path.isAbsolute(dir)) return;
    const real = canonical(dir);
    if (!isDir(real)) return;
    if (!found.has(real)) found.set(real, { dir: real, from: [] });
    if (!found.get(real).from.includes(from)) found.get(real).from.push(from);
  };
  add(env.CLAUDE_CONFIG_DIR, 'env');
  add(path.join(home, '.claude'), 'default');
  for (const name of list(home))
    if (CONFIG_NAME.test(name) && looksLikeConfig(path.join(home, name)))
      add(path.join(home, name), 'home');
  for (const dir of Array.isArray(extra) ? extra : []) add(expand(dir, home), 'config');
  if (snap?.proc)
    for (const row of snap.rows)
      if (row.uid === snap.uid && claudeLike(row))
        add(readEnv(row.pid)?.CLAUDE_CONFIG_DIR, 'process');
  return [...found.values()].sort((a, b) => a.dir.localeCompare(b.dir));
}

// Claude Code keeps one file per running process in <config>/sessions. The pid in its name and
// the start mark inside tell a live session from a file that a crash left behind.
export function readSessions(
  dir,
  { domain = ownDomain(), runs = stillRuns, alive = isAlive } = {},
) {
  const base = path.join(dir, 'sessions');
  const found = { live: [], unread: [] };
  for (const name of list(base)) {
    const pid = Number(/^(\d+)\.json$/.exec(name)?.[1]);
    if (!pid) continue;
    const entry = readStrict(path.join(base, name)).value;
    if (!isPlainObject(entry) || Number(entry.pid) !== pid) {
      if (alive(pid)) found.unread.push(pid);
      continue;
    }
    const here = runs(pid, typeof entry.procStart === 'string' ? entry.procStart : null);
    // A file written in another pid namespace says nothing this machine can check.
    const local = domain == null || entry.pidDomain === domain;
    if (!local || here)
      found.live.push({
        pid,
        version: isVersion(entry.version) ? entry.version : null,
        elsewhere: !local && !here,
      });
  }
  return found;
}

const noList = (why, flags = {}) => ({ ok: false, paths: [], why, ...flags });

// The folders Claude Code has plugins installed in, read strictly: a list that is damaged or of
// an unknown format protects nothing, so it must not pass for an empty one.
export function readInstalled(dir) {
  const file = path.join(dir, 'plugins', 'installed_plugins.json');
  const read = readStrict(file);
  if (read.missing) return noList('it has no list of installed plugins', { missing: true });
  const plugins = read.value?.plugins;
  if (read.damaged || read.value?.version !== 2 || !isPlainObject(plugins))
    return noList('its list of installed plugins cannot be read');
  const records = Object.values(plugins);
  const usable = (record) =>
    typeof record?.installPath === 'string' && path.isAbsolute(record.installPath);
  if (!records.every((entry) => Array.isArray(entry) && entry.every(usable)))
    return noList('its list of installed plugins has an entry without a full path');
  const paths = records.flat().map((record) => canonical(record.installPath));
  if (!paths.length) return noList('its list of installed plugins is empty', { empty: true });
  return { ok: true, paths, mtimeMs: fs.statSync(file).mtimeMs };
}

// Claude Code locks the version a process runs: <version>.lock and <version>#<pid>.lock, each
// naming its pid. A lock ckit cannot read protects its version; one it cannot name spoils all.
export function readLocks(dir, alive = isAlive) {
  const versions = new Set();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    return { ok: error.code === 'ENOENT', versions };
  }
  let ok = true;
  for (const name of names.filter((entry) => entry.endsWith('.lock'))) {
    const version = LOCK.exec(name)?.[1];
    if (!version) {
      ok = false;
      continue;
    }
    const pid = Number(readStrict(path.join(dir, name)).value?.pid);
    if (!Number.isInteger(pid) || pid <= 0 || alive(pid)) versions.add(version);
  }
  return { ok, versions };
}

// The version the `claude` command starts: a link that leads straight into the versions folder.
export function launcherTarget({ launcher, versions }) {
  try {
    if (!fs.lstatSync(launcher).isSymbolicLink()) return null;
    const target = fs.realpathSync(launcher);
    return path.dirname(target) === versions ? target : null;
  } catch {
    return null;
  }
}

// How long Claude Code keeps transcripts in this config directory before it deletes them.
export function retentionDays(dir) {
  const wanted = readStrict(path.join(dir, 'settings.json')).value?.cleanupPeriodDays;
  return Number.isFinite(wanted) && wanted >= 0 ? wanted : DEFAULT_RETENTION_DAYS;
}

// What one config directory holds, for the report: nothing in it is ever an item to remove.
// Conversations are counted as a whole; no project and no session is named.
export function configReport(entry, sessions = readSessions(entry.dir)) {
  const parts = { projects: 0, plugins: 0, other: 0 };
  let lastWrite = 0;
  for (const name of list(entry.dir)) {
    const found = measure(path.join(entry.dir, name));
    parts[Object.hasOwn(parts, name) ? name : 'other'] += found.bytes;
    if (name !== 'plugins') lastWrite = Math.max(lastWrite, found.written);
  }
  return {
    dir: entry.dir,
    from: entry.from,
    bytes: parts.projects + parts.plugins + parts.other,
    parts,
    sessions: sessions.live.length,
    lastWrite,
    retentionDays: retentionDays(entry.dir),
  };
}
