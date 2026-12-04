// What of Claude Code's own files is a leftover: binaries of versions that nothing runs, plugin
// versions that no list of installed plugins has named for weeks, and old MCP logs.
import fs from 'node:fs';
import path from 'node:path';
import { launcherTarget, readInstalled, readLocks, readSessions } from './cache-claude.mjs';
import {
  days,
  entriesOf,
  group,
  guardRoot,
  judge,
  keep,
  makeItem,
  measure,
  plural,
  quiet,
} from './cache-items.mjs';
import { claudeLike, envOf, isIn, programOf, stillRuns, usersOf } from './cache-procs.mjs';
import { list, tilde } from './installs.mjs';
import { compareVersions, isVersion } from './version.mjs';

const VERSION_FILE = /^\d+\.\d+\.\d+$/;
const VISIBLE = /^[^.]/;
const VERSION_DIR = /^(?!\.|temp_)/;
const LOG_DIR = /^mcp-logs-/;
const LOG_FILE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.jsonl$/;
// With one of these set, Claude Code keeps its plugins somewhere else and sweeps nothing itself.
const PLUGIN_ENV = [
  'CLAUDE_CODE_PLUGIN_CACHE_DIR',
  'CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE',
  'CLAUDE_CODE_PLUGIN_SEED_DIR',
];
const EXECUTABLE = 0o111;

export const RULES = {
  'claude-versions': (ctx) =>
    `unused = replaced, run by nothing, not started for ${days(ctx.days['claude-versions'])}; the newest ${ctx.keepVersions === 1 ? 'spare' : `${ctx.keepVersions} spares`} stay${ctx.keepVersions === 1 ? 's' : ''}`,
  'claude-plugins': (ctx) =>
    `unused = no list of installed plugins has named it for ${days(ctx.days['claude-plugins'])}, and no session has it loaded`,
  'claude-logs': (ctx) => `unused = not written for ${days(ctx.days['claude-logs'])}`,
};

const key = ({ dev, ino }) => `${dev}:${ino}`;
function statOf(file) {
  try {
    return file ? fs.statSync(file) : null;
  } catch {
    return null;
  }
}
const sessionsOf = (ctx) =>
  ctx.dirs.map((entry) => ({
    entry,
    ...readSessions(entry.dir, { alive: ctx.alive, domain: ctx.domain }),
  }));

// Why no binary may be called a leftover at all: ckit must know which one is current and must
// be able to see what every Claude Code process runs.
function versionsBlocked(ctx, target, locks, sessions) {
  if (!ctx.snap.proc)
    return 'ckit can tell which binary a process runs only on Linux with /proc; here it only reports';
  if (!ctx.snap.rows.some((row) => row.pid === 1))
    return 'the process list shows only the processes of this user';
  if (!target)
    return 'the `claude` command does not point into this folder, so ckit cannot tell which version is current';
  if (!locks.ok) return `a lock in ${tilde(ctx.paths.locks)} cannot be read`;
  const hidden = ctx.snap.rows.find((row) => claudeLike(row) && programOf(row.pid)?.hidden);
  if (hidden)
    return `a Claude Code process of another user runs here (pid ${hidden.pid}) and ckit cannot see its binary`;
  const unread = sessions.find((found) => found.unread.length);
  if (unread)
    return `the registry entry of a running session cannot be read (pid ${unread.unread[0]})`;
  const far = sessions
    .flatMap((found) => found.live)
    .find((live) => live.elsewhere && !live.version);
  return far ? 'a session of another machine or container is registered without its version' : null;
}

function versionUsers(ctx, target, locks, sessions) {
  const running = new Map();
  for (const row of ctx.snap.rows) {
    const program = row.uid === ctx.snap.uid ? programOf(row.pid) : null;
    if (program && !program.hidden) running.set(key(program), (running.get(key(program)) ?? 0) + 1);
  }
  const registered = new Set(
    sessions.flatMap((found) => found.live.map((live) => live.version)).filter(Boolean),
  );
  const own = statOf(ctx.env.CLAUDE_CODE_EXECPATH);
  return (entry) => {
    const uses = [];
    if (entry.file === target) uses.push('the `claude` command starts it');
    const count = running.get(key(entry.stat)) ?? 0;
    if (count)
      uses.push(`${plural(count, 'process', 'processes')} ${count === 1 ? 'runs' : 'run'} it`);
    else if (registered.has(entry.name)) uses.push('a session is registered on it');
    if (locks.versions.has(entry.name) && !count) uses.push('a process holds its lock');
    if (own && key(own) === key(entry.stat) && !count) uses.push('this session runs it');
    return uses.length ? keep('in-use', `in use: ${uses.join(', ')}`) : null;
  };
}

// The binaries in <data>/claude/versions. Kept: what runs, what is locked, what the `claude`
// command starts, and the newest spares. The rest goes once it was not started for a while.
export function versionItems(ctx) {
  const category = 'claude-versions';
  const root = ctx.paths.versions;
  const guard = guardRoot(root, ctx.guard);
  if (guard.missing) return group(category, null, []);
  if (!guard.ok) return group(category, `${tilde(root)}: ${guard.why}`, []);
  const entries = entriesOf(root, VERSION_FILE, 'file', { dev: guard.dev, uid: ctx.uid }).filter(
    (entry) => isVersion(entry.name) && entry.stat.mode & EXECUTABLE,
  );
  const target = launcherTarget(ctx.paths);
  const locks = readLocks(ctx.paths.locks, ctx.alive);
  const sessions = sessionsOf(ctx);
  const used = versionUsers(ctx, target, locks, sessions);
  const items = entries.map((entry) => {
    const lastUse = Math.max(entry.stat.atimeMs, entry.stat.mtimeMs);
    const bytes = measure(entry.file).bytes;
    return makeItem(category, entry, 'file', {
      bytes,
      lastUse,
      sign: 'started',
      ...judge(used(entry)),
    });
  });
  const newest = (a, b) => b.stamp.mtimeMs - a.stamp.mtimeMs || compareVersions(b.label, a.label);
  const spares = items.filter((item) => item.verdict === 'clean').sort(newest);
  const kept = `the newest ${ctx.keepVersions === 1 ? 'spare stays' : `${ctx.keepVersions} spares stay`} (cache.keepVersions)`;
  spares.forEach((item, index) =>
    Object.assign(
      item,
      index < ctx.keepVersions
        ? keep('kept', kept)
        : judge(quiet(item.lastUse, 'started', ctx.days[category], ctx.now)),
    ),
  );
  return group(category, versionsBlocked(ctx, target, locks, sessions), items);
}

// A variable that moves the plugin cache, in this command's environment or a running session's.
function relocation(ctx) {
  const set = (env) => PLUGIN_ENV.find((name) => env?.[name]);
  const own = set(ctx.env);
  if (own) return `this command runs with ${own} set, which keeps plugins elsewhere`;
  if (!ctx.snap.proc) return null;
  for (const row of ctx.snap.rows) {
    const name = row.uid === ctx.snap.uid && claudeLike(row) ? set(envOf(row.pid)) : null;
    if (name) return `a running session keeps its plugins elsewhere (${name}, pid ${row.pid})`;
  }
  return null;
}

// A session marks the plugin versions it has loaded with a file named by its pid.
function loadedBy(file, ctx) {
  const marks = path.join(file, '.in_use');
  const stat = fs.lstatSync(marks, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory()) return keep('unknown', 'its mark of use cannot be read');
  for (const name of list(marks)) {
    const pid = Number(/^\d+$/.exec(name)?.[0]);
    if (!pid) continue;
    let start = null;
    try {
      start = JSON.parse(fs.readFileSync(path.join(marks, name), 'utf8'))?.procStart ?? null;
    } catch {
      start = null;
    }
    if (stillRuns(pid, typeof start === 'string' ? start : null, { alive: ctx.alive }))
      return keep('in-use', `a session has it loaded (pid ${pid})`);
  }
  return null;
}

// Since when no list has named this version: Claude Code notes it in `.orphaned_at`; without
// that note the list itself was last written no later than the version left it.
function replacedAt(file, installed) {
  const note = fs.lstatSync(path.join(file, '.orphaned_at'), { throwIfNoEntry: false });
  return note?.isFile() ? note.mtimeMs : installed.mtimeMs;
}

function pluginVerdict(entry, found, ctx, { installed, named, claude, mark }) {
  const names = named.some(
    (dir) => dir === entry.file || isIn(dir, entry.file) || isIn(entry.file, dir),
  );
  if (names) return keep('kept', 'installed: a list of installed plugins names it');
  const old = claude.find((row) => row.start == null || row.start <= mark);
  return judge(
    !installed.ok && keep('unknown', installed.why),
    found.foreign && keep('unknown', 'it holds a folder of another device'),
    isIn(ctx.self, entry.file) && keep('in-use', 'ckit itself runs from it'),
    () => loadedBy(entry.file, ctx),
    () => {
      const users = usersOf(entry.file, ctx.snap, ctx.refs);
      return users.length ? keep('in-use', `a process uses it (pid ${users[0]})`) : null;
    },
    old &&
      keep(
        'in-use',
        `a Claude Code process that started before it was replaced still runs (pid ${old.pid})`,
      ),
    () => quiet(mark, 'replaced', ctx.days['claude-plugins'], ctx.now),
  );
}

// The version folders in <config>/plugins/cache/<marketplace>/<plugin>/<version> of every config
// directory. Claude Code removes a replaced one after 14 days, and ckit never does it sooner.
export function pluginItems(ctx) {
  const category = 'claude-plugins';
  const lists = ctx.dirs.map((entry) => ({ entry, installed: readInstalled(entry.dir) }));
  const named = lists.flatMap(({ installed }) => installed.paths);
  const damaged = lists.find(
    ({ installed }) => !installed.ok && !installed.missing && !installed.empty,
  );
  const claude = ctx.snap.rows.filter(claudeLike);
  const items = [];
  const notes = [];
  for (const { entry, installed } of lists) {
    const root = path.join(entry.dir, 'plugins', 'cache');
    const guard = guardRoot(root, ctx.guard);
    if (guard.missing) continue;
    if (!guard.ok) {
      notes.push(`${tilde(root)} is left out: ${guard.why}`);
      continue;
    }
    // A list that cannot be read may name a folder of another config directory.
    const here =
      damaged && damaged.entry !== entry
        ? `the list of installed plugins of ${tilde(damaged.entry.dir)} cannot be read`
        : null;
    const inside = { dev: guard.dev, uid: ctx.uid };
    for (const market of entriesOf(root, VISIBLE, 'dir', inside))
      for (const plugin of entriesOf(market.file, VISIBLE, 'dir', inside))
        for (const version of entriesOf(plugin.file, VERSION_DIR, 'dir', inside)) {
          const found = measure(version.file);
          const mark = replacedAt(version.file, installed);
          const verdict = here
            ? keep('unknown', here)
            : pluginVerdict(version, found, ctx, { installed, named, claude, mark });
          items.push(
            makeItem(category, version, 'dir', {
              label: `${market.name}/${plugin.name}/${version.name}`,
              bytes: found.bytes,
              lastUse: verdict.code === 'kept' ? null : (mark ?? null),
              sign: 'replaced',
              ...verdict,
            }),
          );
        }
  }
  return group(category, items.length ? relocation(ctx) : null, items, notes);
}

// The logs of MCP servers in <cache>/claude-cli-nodejs/<project>/mcp-logs-<server>: one file per
// start of a server, named by its date. A file is shown by server and date, never by project.
export function logItems(ctx) {
  const category = 'claude-logs';
  const root = ctx.paths.logs;
  const guard = guardRoot(root, ctx.guard);
  if (guard.missing) return group(category, null, []);
  if (!guard.ok) return group(category, `${tilde(root)}: ${guard.why}`, []);
  const inside = { dev: guard.dev, uid: ctx.uid };
  const items = [];
  for (const project of entriesOf(root, VISIBLE, 'dir', inside))
    for (const server of entriesOf(project.file, LOG_DIR, 'dir', inside))
      for (const log of entriesOf(server.file, LOG_FILE, 'file', inside))
        items.push(
          makeItem(category, log, 'file', {
            label: `${server.name.slice('mcp-logs-'.length)}/${log.name}`,
            bytes: log.stat.blocks > 0 ? log.stat.blocks * 512 : log.stat.size,
            lastUse: log.stat.mtimeMs,
            sign: 'written',
            ...judge(quiet(log.stat.mtimeMs, 'written', ctx.days[category], ctx.now)),
          }),
        );
  return group(category, null, items);
}
