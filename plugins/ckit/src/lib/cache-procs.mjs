// One look at the processes of this machine for a whole `ckit cache` run: who runs, since when,
// and which files each of them holds. Nothing here changes a process or a file.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseLsof } from './net.mjs';
import { hasProc, PROC } from './procfs.mjs';
import { isAlive, startTicks } from './scope.mjs';

const TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 32 * 1024 * 1024;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// `ps -o lstart=` in the C locale: "Thu Dec  3 09:38:41 2026".
const LSTART = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/;
const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+[\d:]{8}\s+\d{4})\s(.*)$/;
const COLUMNS = ['pid=', 'ppid=', 'uid=', 'lstart=', 'args='].flatMap((column) => ['-o', column]);
const CLAUDE = /^(\S*\/)?claude(\s|$)|claude-code\/cli\.js(\s|$)/;
const CHROME =
  /^(\S*\/)?(chrome|chromium|google-chrome|headless[_-]shell|chrome-headless)[\w-]*(\s|$)/;

const clock = { LC_ALL: 'C', TZ: 'UTC' };

function ps() {
  const run = spawnSync('ps', ['-A', '-ww', ...COLUMNS], {
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT,
    timeout: TIMEOUT_MS,
    env: { ...process.env, ...clock },
  });
  return run.status === 0 ? run.stdout : null;
}

// Every file the processes of one user have open, in one call: `-F pfn` prints a block per pid.
function lsofOf(uid) {
  const run = spawnSync('lsof', ['-nP', '-u', String(uid), '-F', 'pfn'], {
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT,
    timeout: TIMEOUT_MS,
  });
  return run.error || !run.stdout ? null : run.stdout;
}

function startOf(text) {
  const match = LSTART.exec(text.trim());
  const month = match ? MONTHS.indexOf(match[1]) : -1;
  if (month < 0) return null;
  const [day, hour, minute, second, year] = match.slice(2).map(Number);
  return Date.UTC(year, month, day, hour, minute, second);
}

// The processes of every user, with the moment each started. Null when `ps` gave no answer.
export function processRows(run = ps) {
  const out = run();
  if (typeof out !== 'string') return null;
  return out
    .split('\n')
    .map((line) => ROW.exec(line))
    .filter(Boolean)
    .map((match) => ({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      uid: Number(match[3]),
      start: startOf(match[4]),
      args: match[5].trim(),
    }));
}

export function snapshot({
  rows = processRows(),
  proc = hasProc(),
  lsof = lsofOf,
  uid = process.getuid?.() ?? null,
  self = { pid: process.pid, ppid: process.ppid },
  at = Date.now(),
} = {}) {
  return { at, rows: rows ?? [], listed: Array.isArray(rows), proc, lsof, uid, self };
}

// A list that does not show this command and the session it runs in is no evidence about any
// other process: a sandbox or another pid namespace looks exactly like that.
export function blindSpot(snap, env = process.env) {
  if (!snap.listed || !snap.rows.length) return 'the process list could not be read';
  const seen = new Set(snap.rows.map((row) => row.pid));
  const session = Number(env.CLAUDE_PID);
  const wanted = [snap.self.pid, snap.self.ppid];
  if (Number.isInteger(session) && session > 1) wanted.push(session);
  return wanted.every((pid) => seen.has(pid))
    ? null
    : 'the process list does not show this command and the session that started it';
}

export const isIn = (file, dir) => file === dir || file.startsWith(`${dir}${path.sep}`);

// A path in a command line ends where a character begins that cannot continue its last name.
export function mentions(args, target) {
  for (let at = args.indexOf(target); at >= 0; at = args.indexOf(target, at + 1)) {
    const next = args[at + target.length];
    if (next === undefined || !/[\w.-]/.test(next)) return true;
  }
  return false;
}

function link(file) {
  try {
    return fs.readlinkSync(file);
  } catch {
    return null;
  }
}

function names(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function text(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

// Working directory, program, open files and mapped files of one process, as /proc shows them.
function procFiles(pid) {
  const base = `${PROC}/${pid}`;
  const files = [link(`${base}/cwd`), link(`${base}/exe`)];
  for (const fd of names(`${base}/fd`)) files.push(link(`${base}/fd/${fd}`));
  for (const line of text(`${base}/maps`).split('\n')) {
    const at = line.indexOf('/');
    if (at > 0) files.push(line.slice(at));
  }
  return files.filter(Boolean);
}

function lsofFiles(out) {
  const found = new Map();
  for (const block of String(out).split(/^(?=p\d+$)/m)) {
    const { pids, names: files } = parseLsof(block);
    if (pids.length) found.set(pids[0], files);
  }
  return found;
}

// The files that processes of this user hold under `roots`. `known` is false where neither
// /proc nor lsof could tell: then no folder may be called unused.
export function refsUnder(snap, roots) {
  const wanted = roots.filter(Boolean);
  const byPid = new Map();
  const keep = (pid, files) => {
    const inside = files
      .map((file) => file.replace(/ \(deleted\)$/, ''))
      .filter((file) => wanted.some((root) => isIn(file, root)));
    if (inside.length) byPid.set(pid, inside);
  };
  if (snap.proc) {
    for (const row of snap.rows) if (row.uid === snap.uid) keep(row.pid, procFiles(row.pid));
    return { known: names(`${PROC}/${snap.self.pid}/fd`).length > 0, byPid };
  }
  const out = snap.uid == null ? null : snap.lsof(snap.uid);
  const listed = out ? lsofFiles(out) : new Map();
  for (const [pid, files] of listed) keep(pid, files);
  return { known: listed.has(snap.self.pid), byPid };
}

// The processes that name `target` in their command line or hold a file in it.
export function usersOf(target, snap, refs) {
  const pids = new Set();
  for (const row of snap.rows) if (mentions(row.args, target)) pids.add(row.pid);
  for (const [pid, files] of refs.byPid)
    if (files.some((file) => isIn(file, target))) pids.add(pid);
  return [...pids];
}

// The program a process runs, by device and inode, which a rename of the file does not change.
// `hidden` is a program this user may not look at; a process that is gone has neither.
export function programOf(pid) {
  try {
    const stat = fs.statSync(`${PROC}/${pid}/exe`);
    return { dev: stat.dev, ino: stat.ino };
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ESRCH' ? null : { hidden: true };
  }
}

// The environment a process started with; null where it cannot be read.
export function envOf(pid) {
  try {
    const pairs = fs.readFileSync(`${PROC}/${pid}/environ`, 'utf8').split('\0');
    return Object.fromEntries(
      pairs
        .filter((pair) => pair.includes('='))
        .map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
    );
  } catch {
    return null;
  }
}

export const claudeLike = (row) => CLAUDE.test(row.args);
export const chromeLike = (row) => CHROME.test(row.args);

const flat = (mark) => String(mark).trim().replace(/\s+/g, ' ');
const kindOf = (mark) => (/^\d+$/.test(mark) ? 'ticks' : 'text');

// False only when two start marks of one kind differ: the pid then belongs to a later process.
// /proc gives clock ticks and `ps` a date, whose blanks Claude Code and ckit write differently.
export function sameStart(recorded, pid, born = startTicks) {
  if (recorded == null || recorded === '') return true;
  const current = born(pid);
  if (current == null) return true;
  const [then, now] = [flat(recorded), flat(current)];
  return kindOf(then) !== kindOf(now) || then === now;
}

// A process recorded with its pid and start mark that still runs as that same process.
export const stillRuns = (pid, recorded, { alive = isAlive, born = startTicks } = {}) =>
  Number.isInteger(pid) && pid > 0 && alive(pid) && sameStart(recorded, pid, born);
