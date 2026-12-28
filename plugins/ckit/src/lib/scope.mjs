// systemd user scopes for guarded jobs (start, inspect, stop) and the orphan processes a release may kill.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { labelOf, usedMB } from './grant.mjs';
import { hasProc, PROC } from './procfs.mjs';

// A test gives its scopes a prefix of its own, so that no session counts or stops them.
export const UNIT_PREFIX = process.env.CLAUDE_KIT_UNIT_PREFIX || 'ckit-mg-';
const CGROUP_ROOT = '/sys/fs/cgroup';
const KILL_ON_RELEASE = [/--headless/, /\besbuild\b.*--service\b/];
const REVIEW_ON_RELEASE = [
  /node_modules\/karma\b|\bkarma\b/,
  /@angular\/cli\/bin\/ng(\.js)?\b|\bng (serve|test|build|s|t|b)\b/,
  /\b(vite|vitest|jest|storybook|webpack|esbuild)\b/,
];
const USER_MANAGER = /(^|\/)systemd --user\b/;
const MARKER = 'CLAUDE_KIT_GUARD_UNIT=';
const CHAIN_MARKER = 'CLAUDE_KIT_GUARD_CHAIN=';
const PROFILE_FLAG = '--user-data-dir=';
export const RUNNER_ARGS = /\bckit\b.*\bguard\s+run\b/;
const SHOWN = ['Description', 'ControlGroup', 'ActiveState', 'ActiveEnterTimestampMonotonic'];

export function isAvailable() {
  if (process.env.CLAUDE_KIT_NO_SYSTEMD) return false;
  if (process.platform !== 'linux' || !process.env.XDG_RUNTIME_DIR) return false;
  return /^(running|degraded|starting)/.test(systemctl(['is-system-running']).stdout.trim());
}

export const unitName = (session8, label, pid) =>
  `${UNIT_PREFIX}${slug(session8)}-${slug(label)}-${pid}`;

export function describe(fields) {
  return Object.entries(fields)
    .map(([key, value]) => `${key}=${String(value).replace(/\s+/g, '_')}`)
    .join(' ');
}

export function parseDescription(text) {
  const fields = {};
  for (const part of String(text ?? '')
    .trim()
    .split(/\s+/)) {
    const eq = part.indexOf('=');
    if (eq > 0) fields[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return fields;
}

export function listGuardScopes() {
  const list = systemctl([
    'list-units',
    `${UNIT_PREFIX}*.scope`,
    '--plain',
    '--no-legend',
    '--all',
  ]);
  if (!list.ok) return [];
  const units = list.stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((unit) => unit.startsWith(UNIT_PREFIX));
  const scopes = [];
  for (const unit of units) {
    const props = parseProps(
      systemctl(['show', unit, ...SHOWN.flatMap((name) => ['-p', name])]).stdout,
    );
    if (props.ActiveState !== 'active' && props.ActiveState !== 'activating') continue;
    const fields = parseDescription(props.Description);
    const dir = props.ControlGroup ? path.join(CGROUP_ROOT, props.ControlGroup) : null;
    const runner = Number(fields.runner) || 0;
    const limits = dir ? readLimits(dir) : {};
    scopes.push({
      unit,
      dir,
      label: fields.label ?? '?',
      session8: fields.session ?? '?',
      reserveMB: Number(fields.reserve) || 0,
      // A scope of an older ckit has no grant: it may grow to its cap, so that is what it holds.
      grantMB: limits.grantMB ?? (Number(fields.reserve) || 0),
      capMB: limits.capMB ?? null,
      usedMB: dir ? (readJob(dir)?.usedMB ?? null) : null,
      managed: limits.managed ?? false,
      runner,
      repo: fields.repo ?? '',
      born: fields.born ?? null,
      ageS: ageSeconds(props.ActiveEnterTimestampMonotonic),
      currentMB: dir ? readMB(dir, 'memory.current') : null,
      runnerAlive: runner > 0 && isAlive(runner),
    });
  }
  return scopes;
}

// systemd stamps a unit on the monotonic clock, in microseconds; Node's hrtime reads the same clock.
function ageSeconds(startedMicros, nowMicros = Number(process.hrtime.bigint() / 1000n)) {
  const started = Number(startedMicros);
  return started > 0 ? Math.max(0, Math.round((nowMicros - started) / 1e6)) : null;
}

// The grant is set as the scope starts, so that not one page is taken before the brake is on.
export function startScope({ unit, description, capMB, grantMB = capMB, argv, env, cwd }) {
  return spawn(
    'systemd-run',
    [
      '--user',
      '--scope',
      '--collect',
      '--quiet',
      `--unit=${unit}`,
      `--description=${description}`,
      `--property=MemoryMax=${capMB}M`,
      `--property=MemoryHigh=${Math.min(grantMB, capMB)}M`,
      '--property=MemorySwapMax=0',
      '--property=TasksMax=512',
      '--',
      ...argv,
    ],
    { stdio: 'inherit', env, cwd },
  );
}

export function cgroupDir(unit) {
  const group = systemctl(['show', scopeName(unit), '-p', 'ControlGroup', '--value']).stdout.trim();
  return group ? path.join(CGROUP_ROOT, group) : null;
}

// Where the user manager puts a scope it was asked for, read without asking it: on a machine
// that is short its answer can come seconds late, and the job is held at its grant meanwhile.
export function expectedCgroupDir(unit, uid = process.getuid?.()) {
  if (uid == null) return null;
  const slice = `user.slice/user-${uid}.slice/user@${uid}.service/app.slice`;
  const dir = path.join(CGROUP_ROOT, slice, scopeName(unit));
  return fs.existsSync(dir) ? dir : null;
}

export function setOomGroup(dir) {
  try {
    fs.writeFileSync(path.join(dir, 'memory.oom.group'), '1');
    return true;
  } catch {
    return false;
  }
}

export function readMB(dir, file) {
  try {
    const text = fs.readFileSync(path.join(dir, file), 'utf8').trim();
    return text === 'max' ? null : Math.round(Number(text) / 1048576);
  } catch {
    return null;
  }
}

// What a job cannot give up, what it holds together with its page cache, and how long its
// processes have waited for memory. Null once the cgroup is gone.
export function readJob(dir) {
  try {
    const current = Number(fs.readFileSync(path.join(dir, 'memory.current'), 'utf8'));
    const stat = fs.readFileSync(path.join(dir, 'memory.stat'), 'utf8');
    return {
      usedMB: usedMB(current, stat),
      currentMB: Math.round(current / 1048576),
      stallUs: readStall(path.join(dir, 'memory.pressure'))?.someUs ?? 0,
    };
  } catch {
    return null;
  }
}

// The grant is the cgroup's `memory.high`, where the kernel slows a job instead of killing it.
// A managed scope always has a number there, which tells it from a scope of an older ckit.
export function readLimits(dir) {
  const capMB = readMB(dir, 'memory.max');
  const highMB = readMB(dir, 'memory.high');
  const grantMB = capMB === null ? highMB : highMB === null ? capMB : Math.min(highMB, capMB);
  return { capMB, grantMB, managed: highMB !== null };
}

export function writeGrant(dir, grantMB, capMB) {
  try {
    fs.writeFileSync(path.join(dir, 'memory.high'), String(Math.min(grantMB, capMB) * 1048576));
    return true;
  } catch {
    return false;
  }
}

// systemd writes its own values back when it reloads: that would put the grant back to where
// the job started and let an OOM kill take one process of the job instead of all of them.
export function assertLimits(dir, grantMB, capMB) {
  if (readMB(dir, 'memory.high') !== Math.min(grantMB, capMB)) writeGrant(dir, grantMB, capMB);
  if (readText(path.join(dir, 'memory.oom.group')).trim() !== '1') setOomGroup(dir);
}

// A unit that was just killed stays loaded for a moment, and its name cannot be used until then.
export function isLoaded(unit) {
  const state = systemctl(['show', scopeName(unit), '-p', 'LoadState', '--value']).stdout.trim();
  return state !== '' && state !== 'not-found';
}

// A unit that ended as failed keeps its name until systemd is told to forget it.
export const forgetUnit = (unit) => systemctl(['reset-failed', scopeName(unit)]).ok;

// Ends every process of the job at once, without starting a process on a machine that is short.
export function killScope(dir) {
  try {
    fs.writeFileSync(path.join(dir, 'cgroup.kill'), '1');
    return true;
  } catch {
    for (const pid of scopePids(dir)) signal(pid, 'SIGKILL');
    return false;
  }
}

// Every guard scope beside `dir`, read from the cgroup tree: no process is started for it, so a
// runner can afford it on every extension and while the machine is short.
export function siblingScopes(dir) {
  const parent = path.dirname(dir);
  let names;
  try {
    names = fs.readdirSync(parent);
  } catch {
    return [];
  }
  const scopes = [];
  for (const name of names) {
    if (!name.startsWith(UNIT_PREFIX) || !name.endsWith('.scope')) continue;
    const scopeDir = path.join(parent, name);
    const job = readJob(scopeDir);
    if (!job) continue;
    const unit = bareName(name);
    // A cgroup directory is written once, when the scope starts.
    const bornMs = mtimeOf(scopeDir);
    scopes.push({
      unit,
      dir: scopeDir,
      label: labelOf(unit.slice(UNIT_PREFIX.length).replace(/-\d+$/, '')),
      ...readLimits(scopeDir),
      usedMB: job.usedMB,
      bornMs,
      ageS: bornMs === null ? null : Math.max(0, Math.round((Date.now() - bornMs) / 1000)),
    });
  }
  return scopes;
}

// A job whose runner is gone has nobody left to raise its grant and would stay held at it, so
// its grant is lifted to its cap until a release stops the job.
export function liftOrphans(dir, alive = isAlive) {
  let lifted = 0;
  for (const scope of siblingScopes(dir)) {
    const runner = Number(/-(\d+)$/.exec(scope.unit)?.[1]);
    if (!scope.managed || scope.grantMB >= scope.capMB || !(runner > 0) || alive(runner)) continue;
    if (writeGrant(scope.dir, scope.capMB, scope.capMB)) lifted++;
  }
  return lifted;
}

// The user manager's own pressure is what systemd-oomd acts on, so that is the one to stay under.
export function machinePressureFile(dir) {
  // A machine that a test describes has the pressure the test names, or none.
  if (process.env.CLAUDE_KIT_MEMINFO) return process.env.CLAUDE_KIT_PRESSURE ?? null;
  const manager = dir ? path.join(path.dirname(path.dirname(dir)), 'memory.pressure') : null;
  return manager && fs.existsSync(manager) ? manager : `${PROC}/pressure/memory`;
}

export function readStall(file) {
  const text = readText(file);
  const total = (kind) => {
    const match = new RegExp(`^${kind} .*total=(\\d+)`, 'm').exec(text);
    return match ? Number(match[1]) : null;
  };
  const stall = { someUs: total('some'), fullUs: total('full') };
  return stall.someUs === null && stall.fullUs === null ? null : stall;
}

// Chrome's browser process moves itself into a scope of its own; moved back, what it holds
// counts for the job again.
export function recapture(dir, pids) {
  let moved = 0;
  for (const pid of pids) {
    try {
      fs.writeFileSync(path.join(dir, 'cgroup.procs'), String(pid));
      moved++;
    } catch {
      // The process has ended, or belongs to a cgroup this user may not take it from.
    }
  }
  return moved;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

// `kills` counts the processes of the job the kernel killed for memory, `own` how often the job
// ran into its own cap: a kill without the second was the machine running out.
export function readOomEvents(dir) {
  try {
    const text = fs.readFileSync(path.join(dir, 'memory.events'), 'utf8');
    const count = (key) => Number(new RegExp(`^${key} (\\d+)`, 'm').exec(text)?.[1] ?? 0);
    return { kills: count('oom_kill'), own: count('oom') };
  } catch {
    return null;
  }
}

// A killed job's cgroup is gone before the job is reaped, so the OOM verdict comes from the manager's log.
export function oomKilled(unit, sinceMs) {
  const run = spawnSync(
    'journalctl',
    [
      '--user',
      '-u',
      scopeName(unit),
      `--since=@${Math.floor(sinceMs / 1000) - 1}`,
      '-o',
      'cat',
      '-q',
      '--no-pager',
    ],
    { encoding: 'utf8' },
  );
  return /OOM killer/i.test(run.stdout ?? '');
}

// systemd-oomd stops a whole cgroup when the user's programs stall on memory for too long. It
// says so in the system journal only, which not every user may read.
export function oomdKilled(unit, sinceMs) {
  const since = `--since=@${Math.floor(sinceMs / 1000) - 1}`;
  const run = spawnSync(
    'journalctl',
    ['-u', 'systemd-oomd', since, '-o', 'cat', '-q', '--no-pager'],
    { encoding: 'utf8' },
  );
  const name = `/${scopeName(unit)} `;
  return (run.stdout ?? '')
    .split('\n')
    .some((line) => line.startsWith('Killed ') && line.includes(name));
}

export function procCount(dir) {
  try {
    return fs.readFileSync(path.join(dir, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean)
      .length;
  } catch {
    return 0;
  }
}

export function scopePids(dir) {
  try {
    return fs
      .readFileSync(path.join(dir, 'cgroup.procs'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
}

// `owner` is the scope's runner. Chrome's browser process leaves the cgroup and blanks its
// environment, so only its place under the runner still ties it to the job.
export function stopScope(unit, dir = cgroupDir(unit), owner = {}) {
  const members = dir ? scopePids(dir) : [];
  const rows = psRows();
  const outside = [...runnerTree(owner, rows), ...profileSharers(members, rows)].filter(
    (pid) => !members.includes(pid),
  );
  const ok = systemctl(['stop', scopeName(unit)]).ok;
  const escaped = [...new Set([...escapedProcesses(unit), ...outside])];
  killProcesses(escaped);
  return { ok, killed: members.length + escaped.length };
}

// Once its runner is gone, a browser outside the cgroup is tied to the job only by the profile
// directory it shares with the job's processes. The user's own browser names another one, or none.
export function profileSharers(members, rows = psRows(), profile = profileOf) {
  const inScope = new Set(members);
  const flagged = rows.filter((row) => row.args.includes(PROFILE_FLAG));
  const profiles = new Set(
    flagged.filter((row) => inScope.has(row.pid)).map((row) => profile(row.pid)),
  );
  profiles.delete(null);
  return flagged
    .filter((row) => !inScope.has(row.pid) && profiles.has(profile(row.pid)))
    .map((row) => row.pid);
}

// Read from /proc because `ps` joins the arguments with spaces, and a path may hold one.
function profileOf(pid) {
  try {
    const flag = fs
      .readFileSync(`${PROC}/${pid}/cmdline`, 'utf8')
      .split('\0')
      .find((arg) => arg.startsWith(PROFILE_FLAG));
    return flag ? flag.slice(PROFILE_FLAG.length) : null;
  } catch {
    return null;
  }
}

// The clock tick a process started at tells a runner from a later process that got its pid;
// where /proc is missing, the start time `ps` prints does.
export function startTicks(pid) {
  try {
    const stat = fs.readFileSync(`${PROC}/${pid}/stat`, 'latin1');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return hasProc() ? null : startTime(pid);
  }
}

// Locale and time zone are fixed so that every caller reads the same text for the same process.
function startTime(pid) {
  const run = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  });
  return (run.stdout ?? '').trim().replace(/\s+/g, ' ') || null;
}

// A guard runner stops its job, measures it and exits when it is told to end. Returns the ones
// that did within the wait.
export function endRunners(pids, waitMs) {
  for (const pid of pids) signal(pid, 'SIGTERM');
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && living(pids).length) sleepSync(100);
  const left = new Set(living(pids));
  return pids.filter((pid) => !left.has(pid));
}

export function descendants(root, rows = psRows()) {
  const children = new Map();
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row.pid]);
  const found = [];
  for (const queue = [root]; queue.length;) {
    for (const pid of children.get(queue.shift()) ?? []) {
      found.push(pid);
      queue.push(pid);
    }
  }
  return found;
}

export function runnerTree({ runner, born } = {}, rows = psRows(), ticks = startTicks) {
  const row = runner > 0 ? rows.find((item) => item.pid === runner) : null;
  if (!row || !RUNNER_ARGS.test(row.args)) return [];
  if (born && ticks(runner) !== born) return [];
  return descendants(runner, rows);
}

// Chrome's browser process moves itself into app-com.google.Chrome-<pid>.scope, so a job's processes
// outside its cgroup are found by the unit marker the guard puts in every job's environment.
export function escapedProcesses(unit) {
  const bare = bareName(unit);
  return procEntries()
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => pid !== process.pid && guardUnitsOf(pid).includes(bare));
}

export const guardUnitOf = (pid) => marked(environOf(pid), MARKER);

// A process of a job started inside another job is one of that job too: when the outer job is
// killed, the runner of the inner one dies with it and nobody else would end what it ran.
function guardUnitsOf(pid) {
  const items = environOf(pid);
  const chain = marked(items, CHAIN_MARKER);
  return [marked(items, MARKER), ...(chain ? chain.split(',') : [])].filter(Boolean);
}

function marked(items, marker) {
  const entry = items.find((item) => item.startsWith(marker));
  return entry ? entry.slice(marker.length) : null;
}

function environOf(pid) {
  try {
    return fs.readFileSync(`${PROC}/${pid}/environ`, 'latin1').split('\0');
  } catch {
    return [];
  }
}

export const bareName = (unit) => unit.replace(/\.scope$/, '');

// Only Linux has /proc; elsewhere no marker can be read and nothing counts as escaped.
function procEntries() {
  try {
    return fs.readdirSync(PROC);
  } catch {
    return [];
  }
}

// One -o per column is the POSIX spelling, and -ww keeps BSD ps from cutting args at 79 columns.
// -A lists every process for each ps; in the legacy mode of macOS -e adds the environment instead.
const PS_COLUMNS = ['pid=', 'ppid=', 'uid=', 'rss=', 'args='].flatMap((column) => ['-o', column]);

export function psRows() {
  const run = spawnSync('ps', ['-A', '-ww', ...PS_COLUMNS], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const uid = process.getuid?.();
  return (run.stdout ?? '')
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map((match) => ({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      uid: Number(match[3]),
      rssMB: Math.round(Number(match[4]) / 1024),
      args: match[5],
    }))
    .filter((row) => uid === undefined || row.uid === uid);
}

// Orphans were reparented to init or the user manager; only headless Chrome and esbuild services are safe
// to kill, plus any process still carrying the unit marker of a guard job that is no longer running.
export function orphanProcesses({
  rows = psRows(),
  active = [],
  unitOf = guardUnitOf,
  alive = isAlive,
  platform = process.platform,
} = {}) {
  const reapers = new Set([
    1,
    ...rows.filter((row) => USER_MANAGER.test(row.args)).map((row) => row.pid),
  ]);
  const running = new Set(active.map((scope) => bareName(scope.unit)));
  const orphans = [];
  for (const row of rows) {
    // A runner is the guard itself: it ends with its job, however much its arguments look like one.
    if (row.pid === process.pid || RUNNER_ARGS.test(row.args)) continue;
    const unit = unitOf(row.pid);
    if (unit != null && (running.has(unit) || runnerAlive(unit, alive))) continue;
    const named = (patterns) => patterns.some((re) => re.test(row.args));
    // A parent of 1 proves an orphan only on Linux: launchd is the normal parent of a macOS app.
    const action =
      unit != null || (platform === 'linux' && named(KILL_ON_RELEASE))
        ? 'kill'
        : named(KILL_ON_RELEASE) || named(REVIEW_ON_RELEASE)
          ? 'review'
          : null;
    if (action && (unit != null || reapers.has(row.ppid))) orphans.push({ ...row, action });
  }
  return orphans;
}

// Every unit name ends in its runner's pid. A live runner means the job is still on even when no
// scope is listed for it: a job without systemd, or a release that cannot see the user manager.
function runnerAlive(unit, alive) {
  const runner = Number(/-(\d+)$/.exec(unit)?.[1]);
  return runner > 0 && alive(runner);
}

// A negative number names a process group, as it does for kill(2). The wait is for the processes
// named one by one: a group answers for as long as an unreaped member is left in it.
export function killProcesses(pids) {
  const named = pids.filter((pid) => pid > 0);
  for (const pid of living(pids)) signal(pid, 'SIGTERM');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && living(named).length) sleepSync(100);
  for (const pid of living(pids)) signal(pid, 'SIGKILL');
  return pids.length;
}

export const isAlive = (pid) => living([pid]).length > 0;

// A zombie still answers signal 0 until its parent reaps it; it holds no memory and needs no kill.
export function living(pids) {
  const there = pids.filter(answers);
  if (!there.length) return there;
  const dead = hasProc() ? new Set(there.filter(isZombie)) : zombies(there);
  // Asked once more: a zombie that was reaped since the first look is in no list of zombies.
  return there.filter((pid) => !dead.has(pid) && answers(pid));
}

function answers(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function isZombie(pid) {
  try {
    const stat = fs.readFileSync(`${PROC}/${pid}/stat`, 'latin1');
    return stat.charAt(stat.lastIndexOf(')') + 2) === 'Z';
  } catch {
    return false;
  }
}

// Without /proc only `ps` tells a zombie from a running process: its state starts with Z.
function zombies(pids) {
  const list = pids.filter((pid) => pid > 0).join(',');
  if (!list) return new Set();
  const run = spawnSync('ps', ['-o', 'pid=', '-o', 'stat=', '-p', list], { encoding: 'utf8' });
  const rows = (run.stdout ?? '').split('\n').map((line) => line.trim().split(/\s+/));
  return new Set(rows.filter(([, state]) => state?.startsWith('Z')).map(([pid]) => Number(pid)));
}

export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function signal(pid, name) {
  try {
    process.kill(pid, name);
  } catch {
    return;
  }
}

function systemctl(args) {
  const run = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8' });
  return { ok: run.status === 0, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

function parseProps(text) {
  const props = {};
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) props[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return props;
}

// systemd-run adds the suffix to the unit it creates; systemctl needs it spelled out.
function scopeName(unit) {
  return unit.endsWith('.scope') ? unit : `${unit}.scope`;
}

function slug(text) {
  return (
    String(text || 'adhoc')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'adhoc'
  );
}
