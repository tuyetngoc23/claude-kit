// Memory facts shared by the memory-guard hook and skill: readings, budgets by label, measured use.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_STATE_DIR, STATE_DIR as KIT_STATE_DIR } from './root.mjs';

export const FLOOR_MB = 2048;
export const PSI_FULL_LIMIT = 10;
export const BUDGETS = {
  verify: { reserve: 3072, cap: 4096 },
  'verify-tests': { reserve: 2560, cap: 4096 },
  'verify-build': { reserve: 3072, cap: 4096 },
  typecheck: { reserve: 1536, cap: 2560 },
  tests: { reserve: 2560, cap: 3584 },
  build: { reserve: 3072, cap: 4096 },
  serve: { reserve: 2048, cap: 3072 },
  chrome: { reserve: 512, cap: 1536 },
  install: { reserve: 1536, cap: 2560 },
  agent: { reserve: 1024, cap: 2560 },
  default: { reserve: 1024, cap: 2560 },
};
export const STATE_DIR = path.join(KIT_STATE_DIR, 'memory-guard');
// Jobs that stay up for hours: they reach their size early, and what they have not used by then
// is not kept from other jobs.
export const LONG_RUNNING = new Set(['serve', 'chrome']);
const RECENT_PEAKS = 5;

const toMB = (bytes) => Math.round(bytes / 1048576);

// `memoryGuard.floorMB` is null unless the user set it, and null compares as zero: check the type.
export const floorOf = (config) => {
  const floor = config?.memoryGuard?.floorMB;
  return Number.isFinite(floor) && floor >= 0 ? floor : FLOOR_MB;
};

export function parseMeminfo(text) {
  const field = (key) => {
    const match = new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(text);
    return match ? Math.round(Number(match[1]) / 1024) : null;
  };
  return {
    totalMB: field('MemTotal'),
    availableMB: field('MemAvailable'),
    swapTotalMB: field('SwapTotal'),
    swapFreeMB: field('SwapFree'),
  };
}

// Free, speculative and inactive pages are what macOS can hand to a new job (psutil's estimate).
export function parseVmStat(text) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const pages = (kind) => {
    const match = new RegExp(`^Pages ${kind}:\\s+(\\d+)\\.`, 'm').exec(text);
    return match ? Number(match[1]) : null;
  };
  const free = pages('free');
  const inactive = pages('inactive');
  if (!pageSize || free === null || inactive === null) return null;
  return toMB((free + inactive + (pages('speculative') ?? 0)) * pageSize);
}

export function readMemory(platform = process.platform) {
  // A test describes the machine it needs in a file of this format.
  if (process.env.CLAUDE_KIT_MEMINFO) {
    try {
      return parseMeminfo(fs.readFileSync(process.env.CLAUDE_KIT_MEMINFO, 'utf8'));
    } catch {
      // An unreadable file leaves the real readings.
    }
  }
  if (platform === 'linux') {
    try {
      return parseMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'));
    } catch {
      // No procfs in this environment: report what the runtime knows instead.
    }
  }
  return {
    totalMB: toMB(os.totalmem()),
    availableMB: platform === 'darwin' ? vmStatAvailableMB() : toMB(os.freemem()),
    swapTotalMB: null,
    swapFreeMB: null,
  };
}

// os.freemem() on macOS is only the unused pages, which stay near zero on a healthy machine.
function vmStatAvailableMB() {
  const run = spawnSync('vm_stat', { encoding: 'utf8', timeout: 2000 });
  return run.status === 0 ? parseVmStat(run.stdout) : null;
}

// `level` is the verdict a system gives on its own memory (macOS): 'normal', 'warning' or
// 'critical'. A test names it in a line of its own.
export function parsePressure(text) {
  const avg = (kind) => {
    const match = new RegExp(`^${kind} avg10=([\\d.]+)`, 'm').exec(text);
    return match ? Number(match[1]) : null;
  };
  const level = /^level (normal|warning|critical)$/m.exec(text)?.[1] ?? null;
  return { some10: avg('some'), full10: avg('full'), level };
}

// The numbers of the memory-pressure events of macOS, which its sysctl answers with.
const MAC_LEVELS = new Map([
  ['1', 'normal'],
  ['2', 'warning'],
  ['4', 'critical'],
]);

export const parseMacLevel = (text) => MAC_LEVELS.get(String(text).trim()) ?? null;

export function readPressure(platform = process.platform) {
  // A machine that a test describes has the pressure the test names, or none.
  if (process.env.CLAUDE_KIT_MEMINFO) return pressureIn(process.env.CLAUDE_KIT_PRESSURE);
  if (platform === 'darwin') return { some10: null, full10: null, level: macLevel() };
  return pressureIn('/proc/pressure/memory');
}

function pressureIn(file) {
  try {
    return parsePressure(fs.readFileSync(file, 'utf8'));
  } catch {
    return { some10: null, full10: null, level: null };
  }
}

// macOS answers any user. Whatever else comes back leaves the machine without a verdict.
function macLevel() {
  const run = spawnSync('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], {
    encoding: 'utf8',
    timeout: 2000,
  });
  return run.status === 0 ? parseMacLevel(run.stdout) : null;
}

// Pressure as the status line prints it: the system's own verdict where it gives one.
export const pressureText = ({ full10 = null, level = null }) =>
  level ? `pressure ${level}` : `pressure full10 ${full10 ?? '?'}%`;

// The entry of `memoryGuard.budgets` that counts for a label, or null. `verify-tests` and
// `verify-build` take what the user configured for `verify` before they had a name.
export function budgetKey(config, label) {
  const budgets = config?.memoryGuard?.budgets ?? {};
  if (budgets[label] != null) return label;
  return label.startsWith('verify-') && budgets.verify != null ? 'verify' : null;
}

export function configuredBudget(config, label) {
  const key = budgetKey(config, label);
  return key === null ? {} : config.memoryGuard.budgets[key];
}

const peaksFile = () => path.join(STATE_DIR, 'peaks.json');

export function readPeaks() {
  try {
    return JSON.parse(fs.readFileSync(peaksFile(), 'utf8'));
  } catch {
    return {};
  }
}

const recentFile = () => path.join(PROJECT_STATE_DIR, 'memory-peaks.json');

// Per project, because the same label weighs differently from one repository to the next.
export function readRecent() {
  try {
    return JSON.parse(fs.readFileSync(recentFile(), 'utf8'));
  } catch {
    return {};
  }
}

const USED = '@used';
const useKey = (label, command) => `${label} · ${command}`;

// What the previous version measured for a label in this project, page cache included: no reason
// to ask for more, but it keeps the cap where it was and tells which labels stay small.
export function legacyPeak(label) {
  const samples = readRecent()[label]?.recent;
  return Array.isArray(samples) ? Math.max(0, ...samples.filter((mb) => mb > 0)) : 0;
}

// What the runs of one command under one label really held, page cache left out. They live
// beside the older samples, which counted the cache.
export function readUse(label, command) {
  const samples = readRecent()[USED]?.[useKey(label, command)]?.recent;
  return Array.isArray(samples) ? samples.filter((mb) => mb > 0) : [];
}

export function recordUse(label, command, usedMB) {
  if (!(usedMB > 0)) return;
  const at = new Date().toISOString();
  try {
    // peaks.json keeps its one-number shape: an older ckit that shares the state directory reads it.
    const peaks = readPeaks();
    peaks[label] = { peakMB: usedMB, at };
    writeJson(peaksFile(), peaks);
    const recent = readRecent();
    const used = recent[USED] && typeof recent[USED] === 'object' ? recent[USED] : {};
    const key = useKey(label, command);
    const samples = Array.isArray(used[key]?.recent) ? used[key].recent : [];
    used[key] = { recent: [...samples, usedMB].slice(-RECENT_PEAKS), at };
    writeJson(recentFile(), { ...recent, [USED]: used });
  } catch {
    // A state directory that cannot be written costs the measurement, never the job's result.
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function formatMB(mb) {
  if (mb == null || Number.isNaN(mb)) return '?';
  const abs = Math.abs(mb);
  const text = abs >= 1024 ? `${(abs / 1024).toFixed(1)}G` : `${Math.round(abs)}M`;
  return mb < 0 ? `-${text}` : text;
}

// Swap as the status lines print it. A full one is why jobs queue longer and are stopped sooner.
// macOS grows and shrinks its swap by itself: there is no size to set the use against.
export function swapText({ swapTotalMB, swapFreeMB }, platform = process.platform) {
  if (swapTotalMB == null && platform === 'darwin') return 'swap sized by the system';
  const used = swapTotalMB != null ? swapTotalMB - swapFreeMB : null;
  const full = used != null && swapTotalMB > 0 && used >= swapTotalMB * 0.95;
  return `swap used ${formatMB(used)}/${formatMB(swapTotalMB)}${full ? ' (full)' : ''}`;
}

export const sessionTag = (id) =>
  typeof id === 'string' && /^[\w-]{8,}$/.test(id) ? id.slice(0, 8).toLowerCase() : 'adhoc';
