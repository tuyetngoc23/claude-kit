// What agent runs leave behind outside any agent's own folders: profiles of headless Chrome whose
// browser was killed, and tools `npx` downloaded once. And what is only reported, never removed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  days,
  entriesOf,
  group,
  guardItem,
  guardRoot,
  judge,
  keep,
  makeItem,
  measure,
  plural,
  quiet,
  TOMB,
} from './cache-items.mjs';
import { chromeLike, usersOf } from './cache-procs.mjs';
import { INSTALLS_DIR, list, npmCacheDir, npxEntry, readNotes, tilde } from './installs.mjs';
import { canonical, STATE_DIR } from './root.mjs';

const TRASH = String.raw`(\.ckit-trash-[a-z0-9]+-[a-f0-9]{6})?`;
const PROFILE = new RegExp(`^scoped_dir[A-Za-z0-9]{4,16}${TRASH}$`);
const NPX_COPY = new RegExp(`^[0-9a-f]{16}${TRASH}$`);
const HOST = /^[\w.-]{1,64}$/;
const PACKAGE_WORD = /^[\w@/.^~<>=*:-]{1,80}$/;
const BLIND = 'ckit cannot see which files the processes here have open';
const DU_TIMEOUT_MS = 20_000;

export const RULES = {
  'chrome-headless': (ctx) =>
    `unused = no browser holds its lock, no process has a file open in it, nothing inside written for ${days(ctx.days['chrome-headless'])}`,
  npx: (ctx) =>
    `unused = no process runs from it, no file inside read for ${days(ctx.days.npx)}, not approved through the install guard`,
};

// Headless Chrome keeps a profile only on Linux in these two folders; elsewhere ckit knows none.
export function leftoverPaths({
  env = process.env,
  platform = process.platform,
  paths,
  npmCache = npmCacheDir(env),
}) {
  return {
    chrome:
      platform === 'linux'
        ? [paths.configHome, paths.caches].map((dir) => path.join(dir, 'google-chrome-headless'))
        : [],
    npx: path.join(canonical(npmCache), '_npx'),
  };
}

// A running browser holds `SingletonLock`, a link named <host>-<pid>, in its profile.
function lockOf(file, ctx) {
  let target;
  try {
    target = fs.readlinkSync(path.join(file, 'SingletonLock'));
  } catch (error) {
    return error.code === 'ENOENT' ? null : keep('unknown', 'its lock cannot be read');
  }
  const cut = target.lastIndexOf('-');
  const [host, pid] = [target.slice(0, cut), Number(target.slice(cut + 1))];
  if (cut < 1 || !Number.isInteger(pid) || pid <= 0)
    return keep('unknown', 'its lock cannot be read');
  if (host !== ctx.host)
    return keep('unknown', `its lock names another machine${HOST.test(host) ? ` (${host})` : ''}`);
  if (!ctx.alive(pid)) return null;
  // The pid of a browser that is gone may belong to another program by now.
  const row = ctx.snap.rows.find((entry) => entry.pid === pid);
  return row && row.uid === ctx.snap.uid && !chromeLike(row)
    ? null
    : keep('in-use', `a browser holds its lock (pid ${pid})`);
}

function heldBy(file, ctx) {
  const users = usersOf(file, ctx.snap, ctx.refs);
  return users.length
    ? keep(
        'in-use',
        `${plural(users.length, 'process', 'processes')} ${users.length === 1 ? 'uses' : 'use'} it (pid ${users[0]})`,
      )
    : null;
}

// Why a profile folder is in use right now; null when nothing holds it.
export const chromeBusy = (file, ctx) => lockOf(file, ctx) ?? heldBy(file, ctx);

function chromeBlocked(ctx, refused) {
  if (refused) return `${tilde(refused.root)}: ${refused.guard.why}`;
  if (!ctx.refs.known) return BLIND;
  const other = ctx.snap.rows.find((row) => row.uid !== ctx.snap.uid && chromeLike(row));
  return other
    ? `a browser of another user runs here (pid ${other.pid}) and ckit cannot see what it has open`
    : null;
}

// The `scoped_dir…` folders of headless Chrome. A profile and the cache folder of the same name
// belong to one browser, so they are judged together and stay or go together.
export function chromeItems(ctx) {
  const category = 'chrome-headless';
  const roots = ctx.paths.chrome
    .map((root) => ({ root, guard: guardRoot(root, ctx.guard) }))
    .filter(({ guard }) => !guard.missing);
  const pairs = new Map();
  for (const { root, guard } of roots.filter(({ guard }) => guard.ok)) {
    const side = root === ctx.paths.chrome[0] ? 'profile' : 'cache';
    for (const entry of entriesOf(root, PROFILE, 'dir', { dev: guard.dev, uid: ctx.uid }))
      pairs.set(entry.name, [...(pairs.get(entry.name) ?? []), { ...entry, side }]);
  }
  const items = [];
  for (const parts of pairs.values()) {
    const found = parts.map((part) => measure(part.file));
    const written = Math.max(...found.map((part) => part.written));
    const verdict = judge(
      ...parts.map((part) => () => chromeBusy(part.file, ctx)),
      found.some((part) => part.foreign) && keep('unknown', 'it holds a folder of another device'),
      // A folder ckit renamed in an earlier clean was already found unused then.
      () =>
        TOMB.test(parts[0].name) ? null : quiet(written, 'written', ctx.days[category], ctx.now),
    );
    parts.forEach((part, index) =>
      items.push(
        makeItem(category, part, 'dir', {
          label: `${part.name} (${part.side})`,
          bytes: found[index].bytes,
          lastUse: written,
          sign: 'written',
          ...verdict,
        }),
      ),
    );
  }
  const refused = roots.find(({ guard }) => !guard.ok);
  return group(category, items.length || refused ? chromeBlocked(ctx, refused) : null, items);
}

// Why an npx copy is in use right now: npm is installing into it, or a process runs from it.
export function npxBusy(file, ctx) {
  if (fs.lstatSync(path.join(file, 'concurrency.lock'), { throwIfNoEntry: false }))
    return keep('in-use', 'npm holds a lock in it');
  return heldBy(file, ctx);
}

function npxBlocked(ctx, root, guard) {
  if (!guard.ok) return `${tilde(root)}: ${guard.why}`;
  if (!ctx.refs.known) return BLIND;
  if (!ctx.notesReads(root)) return 'the filesystem here does not tell when a file was last read';
  return list(path.join(INSTALLS_DIR, 'locks')).length ? '`ckit installs` is at work' : null;
}

// The packages an npx copy was downloaded for, as npx noted them; shown, never used as a path.
function packagesOf(file) {
  try {
    const noted = JSON.parse(fs.readFileSync(path.join(file, 'package.json'), 'utf8'))?._npx;
    const names = Array.isArray(noted?.packages) ? noted.packages : [];
    return names.filter((name) => typeof name === 'string' && PACKAGE_WORD.test(name)).join(' ');
  } catch {
    return '';
  }
}

// The tools in <npm cache>/_npx. One that `ckit installs` knows is that command's to remove.
export function npxItems(ctx) {
  const category = 'npx';
  const root = ctx.paths.npx;
  const guard = guardRoot(root, ctx.guard);
  if (guard.missing) return group(category, null, []);
  const inside = { dev: guard.dev, uid: ctx.uid };
  const copies = guard.ok
    ? entriesOf(root, NPX_COPY, 'dir', inside).filter(
        (entry) =>
          TOMB.test(entry.name) ||
          (guardItem(entry.file, 'package.json', 'file', inside) &&
            guardItem(entry.file, 'node_modules', 'dir', inside)),
      )
    : [];
  const approved = new Set(
    readNotes()
      .filter((note) => note.kind === 'runner' && note.family === 'npm')
      .map((note) => npxEntry(note.specs, ctx.env))
      .filter(Boolean)
      .map(canonical),
  );
  const items = copies.map((entry) => {
    const found = measure(entry.file, { readsUnder: path.join(entry.file, 'node_modules') });
    const sign = found.read >= found.written ? 'read' : 'written';
    const lastUse = Math.max(found.read, found.written);
    const verdict = judge(
      approved.has(entry.file) &&
        keep('kept', 'approved through the install guard; `ckit installs remove` takes it away'),
      () => npxBusy(entry.file, ctx),
      found.foreign && keep('unknown', 'it holds a folder of another device'),
      () => (TOMB.test(entry.name) ? null : quiet(lastUse, sign, ctx.days[category], ctx.now)),
    );
    const names = packagesOf(entry.file);
    return makeItem(category, entry, 'dir', {
      label: names ? `${entry.name} (${names})` : entry.name,
      bytes: found.bytes,
      lastUse,
      sign,
      ...verdict,
    });
  });
  return group(category, npxBlocked(ctx, root, guard), items);
}

const sizeOf = (target) => (fs.existsSync(target) ? measure(target).bytes : null);

// Antigravity keeps conversations and memory next to a small cache: nothing there is a leftover.
export function agyRows({ home = os.homedir() } = {}) {
  const rows = [];
  const data = path.join(home, '.gemini', 'antigravity-cli');
  const bytes = sizeOf(data);
  if (bytes != null)
    rows.push({
      label: tilde(data),
      bytes,
      text: 'conversations and memory are your data · agy prunes its own logs and old plugin versions · ckit removes nothing here',
    });
  const bin = path.join(home, '.local', 'bin');
  for (const name of list(bin).filter((entry) => /^agy\.\d+\.old$/.test(entry)))
    rows.push({
      label: tilde(path.join(bin, name)),
      bytes: sizeOf(path.join(bin, name)),
      text: "an earlier agy binary · agy's own helper may still start it, so ckit leaves it alone",
    });
  return rows;
}

// Claude Code's temporary files: session scratchpads and task output. A session that was
// resumed still needs them, and the system clears /tmp at boot, so they are only counted.
export function tempRows(ctx) {
  const bytes = sizeOf(ctx.paths.temp);
  if (bytes == null) return [];
  const text = `${ctx.paths.temp} · scratchpads and task output of sessions, which a resumed session still needs · ckit leaves them alone`;
  return [{ label: 'temp files', bytes, text }];
}

export function kitRows() {
  const bytes = sizeOf(STATE_DIR);
  return bytes == null
    ? []
    : [{ label: tilde(STATE_DIR), bytes, text: "ckit's own state · it prunes itself" }];
}

const OWN_CLEANER = 'its own cleaner: ';
const SHARED = [
  ['npm cache', (ctx) => path.join(path.dirname(ctx.paths.npx), '_cacache'), '`npm cache verify`'],
  [
    'pnpm store',
    (ctx) =>
      ctx.platform === 'darwin'
        ? path.join(ctx.home, 'Library', 'pnpm', 'store')
        : path.join(ctx.home, '.local', 'share', 'pnpm', 'store'),
    '`pnpm store prune`',
  ],
  ['pnpm cache', (ctx) => path.join(ctx.paths.caches, 'pnpm'), null],
  ['yarn cache', (ctx) => path.join(ctx.paths.caches, 'yarn'), '`yarn cache clean`'],
  ['bun cache', (ctx) => path.join(ctx.home, '.bun', 'install', 'cache'), '`bun pm cache rm`'],
];

// `du` with a time limit: these stores hold hundreds of thousands of files, and a report must
// not keep the disk busy for minutes.
function duBytes(target) {
  const run = spawnSync('du', ['-sk', '--', target], { encoding: 'utf8', timeout: DU_TIMEOUT_MS });
  const kb = Number(/^(\d+)\s/.exec(run.stdout ?? '')?.[1]);
  return run.error || !Number.isFinite(kb) ? null : kb * 1024;
}

// The stores package managers share between all projects. Every project on the machine uses
// them, so ckit only measures them and names the command of the tool that owns each.
export function packageRows(ctx, size = duBytes) {
  return SHARED.map(([label, where, command]) => ({ label, dir: where(ctx), command }))
    .filter(({ dir }) => fs.existsSync(dir))
    .map(({ label, dir, command }) => ({
      label,
      bytes: size(dir),
      text: `${tilde(dir)} · shared by every project${command ? ` · ${OWN_CLEANER}${command}` : ''}`,
    }));
}
