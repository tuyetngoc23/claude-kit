// One scan for `ckit cache`: the thresholds, what the rules need to know about this machine, the
// five groups of leftovers in a fixed order, and the places where ckit reports but removes nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tally } from './cache-call.mjs';
import { claudePaths, configDirs, configReport, ownDomain, readSessions } from './cache-claude.mjs';
import {
  logItems,
  pluginItems,
  RULES as CLAUDE_RULES,
  versionItems,
} from './cache-claude-rules.mjs';
import { group, notesReads, ownUid, realHome } from './cache-items.mjs';
import {
  agyRows,
  chromeItems,
  kitRows,
  leftoverPaths,
  npxItems,
  packageRows,
  RULES as LEFTOVER_RULES,
  tempRows,
} from './cache-leftovers.mjs';
import { blindSpot, refsUnder, snapshot } from './cache-procs.mjs';
import { DEFAULTS, isPlainObject, loadConfig } from './config.mjs';
import { canonical } from './root.mjs';
import { isAlive } from './scope.mjs';

// Claude Code removes a replaced plugin version after 14 days; ckit must not be the faster one.
const PLUGIN_FLOOR_DAYS = 14;
const RULES = { ...CLAUDE_RULES, ...LEFTOVER_RULES };

export const GROUPS = [
  { id: 'claude-versions', title: 'binaries', unit: ['version', 'versions'], items: versionItems },
  {
    id: 'claude-plugins',
    title: 'plugin versions',
    unit: ['folder', 'folders'],
    items: pluginItems,
  },
  { id: 'claude-logs', title: 'MCP logs', unit: ['file', 'files'], items: logItems },
  {
    id: 'chrome-headless',
    title: 'headless Chrome profiles',
    unit: ['folder', 'folders'],
    items: chromeItems,
  },
  { id: 'npx', title: 'npx copies', unit: ['copy', 'copies'], items: npxItems },
];
export const CATEGORY_IDS = GROUPS.map(({ id }) => id);
export { tally };
export const floorOf = (id) => (id === 'claude-plugins' ? PLUGIN_FLOOR_DAYS : 1);

const whole = (value) => (Number.isInteger(value) && value >= 1 ? value : null);

// What the config and the command line ask for. `older` sets one number for every group, and
// no number gets below the floor of its group.
export function thresholds(cache, { older = null, only = null } = {}) {
  const base = DEFAULTS.cache;
  const wanted = isPlainObject(cache?.unusedDays) ? cache.unusedDays : {};
  const days = Object.fromEntries(
    CATEGORY_IDS.map((id) => [
      id,
      Math.max(floorOf(id), whole(older) ?? whole(wanted[id]) ?? base.unusedDays[id]),
    ]),
  );
  const listed = only ?? (Array.isArray(cache?.clean) ? cache.clean : base.clean);
  return {
    days,
    keepVersions: whole(cache?.keepVersions) ?? base.keepVersions,
    clean: CATEGORY_IDS.filter((id) => listed.includes(id)),
  };
}

// Everything the rules look at, gathered once: the paths, the config directories, one process
// list. The open files of the processes are read only when a rule asks for them.
export function makeContext({
  env = process.env,
  cache = loadConfig().cache,
  older = null,
  only = null,
  now = Date.now(),
  platform = process.platform,
  snap = snapshot(),
  alive = isAlive,
  readsNoted = notesReads,
  host = os.hostname(),
  domain = ownDomain(platform),
} = {}) {
  const home = realHome();
  const uid = ownUid();
  const claude = claudePaths({ env, home, platform, uid: uid ?? 0 });
  const paths = { ...claude, ...leftoverPaths({ env, platform, paths: claude }) };
  const dirs = configDirs({ env, home, extra: cache?.configDirs, snap });
  const roots = [
    ...paths.chrome,
    paths.npx,
    ...dirs.map((entry) => path.join(entry.dir, 'plugins', 'cache')),
  ];
  let refs = null;
  return {
    env,
    home,
    uid,
    now,
    platform,
    paths,
    dirs,
    snap,
    host,
    domain,
    guard: { home, uid },
    alive,
    notesReads: readsNoted,
    // The plugin folder this very command runs from, which a clean must never take away.
    self: canonical(fileURLToPath(new URL('../..', import.meta.url))),
    get refs() {
      return (refs ??= refsUnder(snap, roots));
    },
    ...thresholds(cache, { older, only }),
  };
}

const set = (value) => Boolean(value) && !/^(0|false|no|off)$/i.test(value);
const there = (file) => fs.existsSync(file);

// Where ckit only reports. In a container, a sandbox or WSL the process list and the registries
// may show another machine than the one whose files are here; Claude Code sweeps nothing there either.
export function refusal(ctx, { marker = there, release = os.release() } = {}) {
  const { env } = ctx;
  if (ctx.platform === 'win32') return 'ckit does not clean on Windows';
  if (ctx.uid == null) return 'ckit cannot tell which user it runs as';
  if (ctx.uid === 0) return 'this command runs as root';
  if (fs.statSync(ctx.home, { throwIfNoEntry: false })?.uid !== ctx.uid)
    return 'the home directory belongs to another user';
  if (set(env.IS_SANDBOX) || set(env.CLAUDE_CODE_BUBBLEWRAP))
    return 'this command runs in a sandbox';
  if (marker('/.dockerenv') || marker('/run/.containerenv') || env.container)
    return 'this command runs in a container';
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || /microsoft/i.test(release))
    return 'this command runs in WSL';
  return blindSpot(ctx.snap, env);
}

function itemsOf(entry, ctx) {
  try {
    return entry.items(ctx);
  } catch (error) {
    return group(entry.id, `ckit could not read it (${error.code ?? error.message})`, []);
  }
}

// The groups in their fixed order, each with its items and their verdicts. `selected` tells
// whether this run may clean the group; a place that is refused as a whole blocks every group.
export function scan(ctx, { only = CATEGORY_IDS, refused = refusal(ctx) } = {}) {
  const groups = GROUPS.filter(({ id }) => only.includes(id)).map((entry) => {
    const found = itemsOf(entry, ctx);
    const blocked = refused ?? found.blocked;
    return {
      ...group(entry.id, blocked, found.items, found.notes),
      title: entry.title,
      unit: entry.unit,
      rule: RULES[entry.id](ctx),
      selected: ctx.clean.includes(entry.id),
    };
  });
  return { refused, groups };
}

// What this run may remove: the items found unused in the groups it was asked to clean.
export const candidates = (groups) =>
  groups
    .filter((found) => found.selected)
    .flatMap((found) => found.items.filter((item) => item.verdict === 'clean'));

function diskOf(dir) {
  try {
    const disk = fs.statfsSync(dir);
    return { free: disk.bavail * disk.bsize, total: disk.blocks * disk.bsize };
  } catch {
    return null;
  }
}

// What is measured but never removed: the config directories with the conversations in them,
// temporary files, other agents, ckit's own state and, when asked for, the shared package caches.
export function survey(ctx, { all = false } = {}) {
  return {
    disk: diskOf(ctx.home),
    configs: ctx.dirs.map((entry) =>
      configReport(entry, readSessions(entry.dir, { alive: ctx.alive, domain: ctx.domain })),
    ),
    temp: tempRows(ctx),
    agents: agyRows({ home: ctx.home }),
    kit: kitRows(),
    packages: all ? packageRows(ctx) : null,
  };
}
