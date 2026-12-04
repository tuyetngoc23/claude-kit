// What Claude installed with the user's consent: temporary packages ckit must remove, kept ones and
// approved installs that stay. Filesystem only; the commands that install live in install-ops.mjs.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PACKAGE_NAME, PACKAGE_SPEC, packageName } from './install-rules.mjs';
import { writeJson } from './memory.mjs';
import { packageManagerOf } from './project.mjs';
import { canonical, isUnderRoot, projectHash, readJson, ROOT, STATE_DIR } from './root.mjs';

export const INSTALLS_DIR = path.join(STATE_DIR, 'installs');
export const TOOLBOX = path.join(INSTALLS_DIR, 'toolbox');
export const TOOLBOX_BIN = path.join(TOOLBOX, 'node_modules', '.bin');

const ID = /^[a-z0-9]+-[a-f0-9]{6}$/;
const SESSION = /^[\w-]{8,64}$/;
const TOOL_USE = /^[\w-]{1,80}$/;
const BARE = /^[a-z0-9][\w.-]*$/i;
export const NPX_DIR = /^[0-9a-f]{16}$/;
// A folder pnpm made in node_modules/.pnpm: one path segment, so it can never point elsewhere.
export const VIRTUAL_DIR = /^[@a-z0-9][\w.@+-]*$/i;
const NOTE_KINDS = new Set(['runner', 'global', 'user', 'system', 'download', 'script']);
const MANIFESTS = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
]);
const ORPHAN_AGE_MS = 12 * 3_600_000;
const TTL_MS = {
  pending: 86_400_000,
  tmp: 6 * 3_600_000,
  snapshots: 86_400_000,
  events: 7 * 86_400_000,
  ended: 30 * 86_400_000,
  synced: 30 * 86_400_000,
};

const sub = (...parts) => path.join(INSTALLS_DIR, ...parts);
const now = () => new Date().toISOString();
const sameList = (a, b) => a.length === b.length && a.every((item, index) => item === b[index]);
const strings = (value, pattern) =>
  Array.isArray(value) && value.every((item) => typeof item === 'string' && pattern.test(item));

export const newId = () => `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
export const tilde = (file) =>
  file === os.homedir() || file.startsWith(`${os.homedir()}${path.sep}`)
    ? `~${file.slice(os.homedir().length)}`
    : file;

export function exists(file) {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

export function list(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function hashOf(file) {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

const readAll = (kind) =>
  list(sub(kind))
    .filter((file) => file.endsWith('.json'))
    .map((file) => readJson(sub(kind, file)))
    .filter((value) => value !== null && typeof value === 'object');

// The ledger feeds argv to npm and pnpm and names files to restore, so an entry that does not look
// like one ckit wrote is ignored.
export function isEntry(entry) {
  if (entry === null || typeof entry !== 'object' || !ID.test(entry.id ?? '')) return false;
  if (!entry.names?.length || !strings(entry.names, PACKAGE_NAME)) return false;
  if (!strings(entry.specs, PACKAGE_SPEC) || !strings(entry.added, /^node_modules\//)) return false;
  if (entry.added.some((key) => key.split('/').includes('..'))) return false;
  if (!strings(entry.virtual ?? [], VIRTUAL_DIR)) return false;
  if (entry.kind === 'tool') return entry.manager === 'npm' && entry.dir === TOOLBOX;
  if (entry.kind !== 'project' || (entry.manager !== 'npm' && entry.manager !== 'pnpm'))
    return false;
  if (![entry.dir, entry.root].every((dir) => typeof dir === 'string' && path.isAbsolute(dir)))
    return false;
  return (entry.files ?? []).every(
    (file) =>
      MANIFESTS.has(path.basename(file?.path ?? '')) &&
      [entry.dir, entry.root].includes(path.dirname(file.path)) &&
      /^\d+$/.test(String(file.copy ?? '0')),
  );
}

export const readEntries = () =>
  readAll('entries')
    .filter(isEntry)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));

export const unreadableEntries = () =>
  list(sub('entries')).filter(
    (file) => file.endsWith('.json') && !isEntry(readJson(sub('entries', file))),
  );

export const temporaryEntries = (session) =>
  readEntries().filter((entry) => !entry.kept && (!session || entry.session === session));

export function saveEntry(entry) {
  writeJson(sub('entries', `${entry.id}.json`), entry);
  return entry;
}

export function dropEntry(entry) {
  fs.rmSync(sub('entries', `${entry.id}.json`), { force: true });
  for (const kind of ['snapshots', 'tmp'])
    fs.rmSync(sub(kind, entry.id), { recursive: true, force: true });
}

const isNote = (note) =>
  NOTE_KINDS.has(note?.kind) &&
  typeof note.tool === 'string' &&
  typeof note.family === 'string' &&
  strings(note.names, /^/) &&
  strings(note.specs, /^/);

export const readNotes = () =>
  readAll('notes')
    .filter((note) => ID.test(note.id ?? '') && isNote(note))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));

export function dropNote(note) {
  fs.rmSync(sub('notes', `${note.id}.json`), { force: true });
}

// Written when the guard asks; it only becomes a note once the command has actually run.
export function savePending(toolUseId, session, notes) {
  if (!TOOL_USE.test(toolUseId ?? '') || !notes.length) return;
  writeJson(sub('pending', `${toolUseId}.json`), { session: session ?? null, at: now(), notes });
}

// Runs after the tool did: a prompt the user declined never gets here, so nothing is recorded.
export function settlePending(toolUseId) {
  if (!TOOL_USE.test(toolUseId ?? '')) return [];
  const file = sub('pending', `${toolUseId}.json`);
  const pending = readJson(file);
  if (!pending) return [];
  fs.rmSync(file, { force: true });
  const known = readNotes();
  return (Array.isArray(pending.notes) ? pending.notes : []).filter(isNote).map((note) => {
    const same = known.find(
      (item) =>
        item.kind === note.kind && item.tool === note.tool && sameList(item.specs, note.specs),
    );
    const saved = { ...note, id: same?.id ?? newId(), session: pending.session, at: pending.at };
    writeJson(sub('notes', `${saved.id}.json`), saved);
    return saved;
  });
}

const sessionKey = (session) => (SESSION.test(session ?? '') ? session : 'adhoc');

export function recordEvent(session, event) {
  const file = sub('events', `${sessionKey(session)}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ at: now(), ...event })}\n`);
}

export function takeEvents(session) {
  const file = sub('events', `${sessionKey(session)}.jsonl`);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  fs.rmSync(file, { force: true });
  return text
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

export function markEnded(session) {
  if (!SESSION.test(session ?? '')) return;
  fs.mkdirSync(sub('ended'), { recursive: true });
  fs.writeFileSync(sub('ended', session), `${now()}\n`);
}

// A resumed session keeps its id, so its installs stop counting as leftovers again.
export function markStarted(session) {
  if (SESSION.test(session ?? '')) fs.rmSync(sub('ended', session), { force: true });
}

// Temporary installs nobody is left to remove: their session ended, or they are older than a day's work.
export function leftovers(session) {
  const cutoff = Date.now() - ORPHAN_AGE_MS;
  return temporaryEntries().filter(
    (entry) =>
      entry.session !== session &&
      (!SESSION.test(entry.session ?? '') ||
        exists(sub('ended', entry.session)) ||
        (Date.parse(entry.at) || 0) < cutoff),
  );
}

export function pruneState() {
  for (const [kind, ttl] of Object.entries(TTL_MS)) {
    const cutoff = Date.now() - ttl;
    for (const name of list(sub(kind))) {
      // A snapshot holds the bytes to restore for as long as its entry is on the ledger.
      if (kind === 'snapshots' && exists(sub('entries', `${name}.json`))) continue;
      try {
        if (fs.lstatSync(sub(kind, name)).mtimeMs < cutoff)
          fs.rmSync(sub(kind, name), { recursive: true, force: true });
      } catch {
        // already gone
      }
    }
  }
}

// Disk blocks rather than apparent size, and a hard-linked file once: what `du` would report.
// `visit` is shown every entry on the way, for a caller that needs more than the size.
export function dirSize(target, visit) {
  const seen = new Set();
  const stack = [target];
  let bytes = 0;
  while (stack.length) {
    const current = stack.pop();
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      continue;
    }
    visit?.(stat, current);
    if (stat.nlink > 1 && !stat.isDirectory()) {
      const inode = `${stat.dev}:${stat.ino}`;
      if (seen.has(inode)) continue;
      seen.add(inode);
    }
    bytes += stat.blocks > 0 ? stat.blocks * 512 : stat.size;
    if (stat.isDirectory()) for (const name of list(current)) stack.push(path.join(current, name));
  }
  return bytes;
}

export function formatBytes(bytes) {
  if (!(bytes > 0)) return '0K';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}G`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)}M`;
  return `${Math.max(1, Math.round(bytes / 1024))}K`;
}

export function installedVersion(dir, name) {
  if (!PACKAGE_NAME.test(name)) return null;
  return readJson(path.join(dir, 'node_modules', name, 'package.json'))?.version ?? null;
}

// The packages npm believes are in node_modules, from the lockfile it keeps inside that folder.
function recordedPackages(root) {
  const packages = readJson(path.join(root, 'node_modules', '.package-lock.json'))?.packages;
  return new Map(
    Object.entries(packages ?? {})
      .filter(([key]) => key.startsWith('node_modules/'))
      .map(([key, value]) => [key, value?.version ?? '']),
  );
}

// npm's record can be missing or stale, so the top-level folders on disk count as well.
export function actualPackages(root) {
  const base = path.join(root, 'node_modules');
  const visible = (dir) => list(dir).filter((name) => !name.startsWith('.'));
  const folders = visible(base).flatMap((name) =>
    name.startsWith('@')
      ? visible(path.join(base, name)).map((inner) => `node_modules/${name}/${inner}`)
      : [`node_modules/${name}`],
  );
  return new Set([...recordedPackages(root).keys(), ...folders]);
}

export const installedIn = ({ dir, root = dir }, name) =>
  installedVersion(dir, name) ?? (root === dir ? null : installedVersion(root, name));

function managerAt(dir) {
  const found = packageManagerOf(dir).split('@')[0];
  if (found !== 'none') return found;
  return exists(path.join(dir, 'node_modules', '.package-lock.json')) ? 'npm' : null;
}

// Inside the session's repository the nearest package.json up to its root counts; outside it only
// the directory itself, so a stray package.json in a parent folder is never installed into.
export function projectOf(cwd = process.cwd()) {
  const start = canonical(cwd);
  const inside = start === ROOT || isUnderRoot(start, ROOT);
  let dir = start;
  while (!exists(path.join(dir, 'package.json'))) {
    if (!inside || dir === ROOT) return null;
    dir = path.dirname(dir);
  }
  let root = dir;
  let manager = managerAt(root);
  while (!manager && inside && root !== ROOT) {
    root = path.dirname(root);
    manager = managerAt(root);
  }
  if (!manager) root = dir;
  return {
    dir,
    root,
    manager,
    label: inside ? path.relative(ROOT, dir) || path.basename(ROOT) : tilde(dir),
    modules: exists(path.join(dir, 'node_modules')) || exists(path.join(root, 'node_modules')),
  };
}

const preview = (keys) =>
  `${keys
    .slice(0, 3)
    .map((key) => key.replace(/^node_modules\//, ''))
    .join(', ')}${keys.length > 3 ? `, +${keys.length - 3} more` : ''}`;

// npm reads npm-shrinkwrap.json first when a project has both.
const npmLock = (root) =>
  (
    readJson(path.join(root, 'npm-shrinkwrap.json')) ??
    readJson(path.join(root, 'package-lock.json'))
  )?.packages ?? null;

const syncedFile = (root) => sub('synced', `${projectHash(root)}.json`);
const pnpmLocks = (root) => ({
  wanted: hashOf(path.join(root, 'pnpm-lock.yaml')),
  installed: hashOf(path.join(root, 'node_modules', '.pnpm', 'lock.yaml')),
});

// Once ckit has put pnpm-lock.yaml back, pnpm's own copy may say the same in other bytes.
export function markSynced(root) {
  writeJson(syncedFile(root), pnpmLocks(root));
}

function pnpmDrift(root) {
  const { wanted, installed } = pnpmLocks(root);
  if (wanted && wanted === installed) return null;
  if (!wanted || !installed)
    return "pnpm-lock.yaml or pnpm's record of what is installed is missing, so ckit cannot tell what else pnpm would change";
  const known = readJson(syncedFile(root));
  return known?.wanted === wanted && known?.installed === installed
    ? null
    : 'node_modules does not match pnpm-lock.yaml byte for byte, so pnpm may install, update or rewrite more than this one package';
}

// npm and pnpm bring node_modules in line with the lockfile on every run, so anything out of line
// would be installed or deleted as a side effect of a temporary install. Null when all is in line.
export function projectDrift({ manager, root }) {
  if (manager === 'pnpm') return pnpmDrift(root);
  if (manager !== 'npm') return null;
  const locked = npmLock(root);
  if (!locked)
    return 'there is no package-lock.json in the current format, so ckit cannot tell what else npm would install or delete along the way';
  const ours = new Set(
    readEntries()
      .filter((entry) => entry.root === root)
      .flatMap((entry) => [...entry.added, ...entry.names.map((name) => `node_modules/${name}`)]),
  );
  const foreign = [...actualPackages(root)].filter(
    (key) => !Object.hasOwn(locked, key) && !ours.has(key),
  );
  if (foreign.length)
    return `node_modules holds packages its lockfile does not list (${preview(foreign)}), and npm would delete them`;
  const keys = Object.keys(locked).filter((key) => key.startsWith('node_modules/'));
  const missing = keys.filter(
    (key) => !locked[key]?.optional && !locked[key]?.link && !exists(path.join(root, key)),
  );
  if (missing.length)
    return `some locked dependencies are not installed (${preview(missing)}), and npm would install them as well`;
  const recorded = recordedPackages(root);
  const replaced = keys.filter(
    (key) => recorded.get(key) && locked[key]?.version && recorded.get(key) !== locked[key].version,
  );
  return replaced.length
    ? `node_modules holds other versions than the lockfile lists (${preview(replaced)}), and npm would replace them`
    : null;
}

function npmSetting(key, env) {
  const fromEnv = env[`npm_config_${key}`] ?? env[`NPM_CONFIG_${key.toUpperCase()}`];
  if (fromEnv) return fromEnv;
  let lines = [];
  try {
    lines = fs.readFileSync(path.join(os.homedir(), '.npmrc'), 'utf8').split('\n');
  } catch {
    return null;
  }
  const line = lines.find((text) => new RegExp(`^\\s*${key}\\s*=`).test(text));
  const value = line
    ?.slice(line.indexOf('=') + 1)
    .trim()
    .replace(/^["']|["']$/g, '');
  return value
    ? value.replace(/^~(?=$|\/)/, os.homedir()).replace(/\$\{HOME\}/g, os.homedir())
    : null;
}

export const npmCacheDir = (env = process.env) =>
  npmSetting('cache', env) ?? path.join(os.homedir(), '.npm');

const npmPrefix = (env) =>
  npmSetting('prefix', env) ?? path.resolve(path.dirname(process.execPath), '..');

// npx keeps each downloaded tool in <cache>/_npx/<hash> and records there the specs it was given.
export function npxEntry(specs, env = process.env) {
  const base = path.join(npmCacheDir(env), '_npx');
  const wanted = [...specs].sort();
  for (const name of list(base).filter((item) => NPX_DIR.test(item))) {
    const packages = readJson(path.join(base, name, 'package.json'))?._npx?.packages;
    if (Array.isArray(packages) && sameList([...packages].sort(), wanted))
      return path.join(base, name);
  }
  return null;
}

export function onPath(name, env = process.env) {
  if (!BARE.test(name)) return null;
  for (const dir of [...String(env.PATH ?? '').split(path.delimiter), TOOLBOX_BIN]) {
    const file = path.join(dir, name);
    try {
      if (!path.isAbsolute(dir)) continue;
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return tilde(file);
    } catch {
      // not in this directory
    }
  }
  return null;
}

function binAbove(start, name) {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (exists(path.join(dir, 'node_modules', '.bin', name))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

// npm's own rule for where a project starts: the nearest folder with a package.json or node_modules.
function npmLocalPrefix(start) {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (exists(path.join(dir, 'package.json')) || exists(path.join(dir, 'node_modules')))
      return dir;
    if (path.dirname(dir) === dir) return start;
  }
}

// A bare name is satisfied by any installed version, a version only by exactly that one; ranges and
// tags never count, so a doubtful case asks instead of slipping through.
function satisfies(dir, spec) {
  const name = packageName(spec);
  const wanted = spec.slice(name.length + 1);
  const version = installedVersion(dir, name);
  return Boolean(version) && (!wanted || wanted === version);
}

function toolStatus(spec, env) {
  const name = packageName(spec);
  const wanted = spec.slice(name.length + 1);
  const held = installedVersion(TOOLBOX, name);
  if (held)
    return !wanted || wanted === held ? { present: "ckit's tool folder" } : { conflict: held };
  if (wanted) return {};
  if (installedVersion(path.join(npmPrefix(env), 'lib'), name))
    return { present: 'global npm packages' };
  const found = onPath(name, env);
  return found ? { present: found } : {};
}

// Mirrors the order npx itself looks in (project, global, its own cache) before it downloads.
function runnerStatus({ family, specs, command, localFirst, cwd }, env) {
  const bare = command && BARE.test(command) ? command : null;
  const start = canonical(cwd ?? process.cwd());
  if (family === 'npm') {
    const prefix = npmLocalPrefix(start);
    const globalDir = npmPrefix(env);
    if (bare && (binAbove(prefix, bare) || exists(path.join(globalDir, 'bin', bare))))
      return { present: true };
    const lib = path.join(globalDir, 'lib');
    if (specs.every((spec) => satisfies(prefix, spec) || satisfies(lib, spec)))
      return { present: true };
    const cached = npxEntry(specs, env);
    if (cached && specs.every((spec) => installedVersion(cached, packageName(spec))))
      return { present: true };
  } else {
    if (family === 'bun' && localFirst && bare && binAbove(start, bare)) return { present: true };
    const approved = readNotes().some(
      (note) => note.kind === 'runner' && note.family === family && sameList(note.specs, specs),
    );
    if (approved) return { present: true };
  }
  const direct = bare ? onPath(bare, env) : null;
  return direct ? { direct } : {};
}

// What is already on this machine, for the install rules: filesystem checks only, nothing is run.
export function machineLookup(env = process.env) {
  return {
    tool: (spec) => toolStatus(spec, env),
    project(cwd) {
      const project = projectOf(cwd);
      return project && { ...project, drift: projectDrift(project) };
    },
    inProject(cwd, name) {
      const project = projectOf(cwd);
      return project ? installedIn(project, name) : null;
    },
    entry: (name) => temporaryEntries().find((entry) => entry.names.includes(name)) ?? null,
    // What the user approved to stay: a kept tool, or an install the guard told them would stay.
    approved: (name) =>
      [...readEntries().filter((entry) => entry.kept), ...readNotes()].some((item) =>
        item.names.includes(name),
      ),
    runner: (detection) => runnerStatus(detection, env),
  };
}
