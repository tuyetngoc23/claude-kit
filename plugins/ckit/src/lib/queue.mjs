// What the guards of every session share on a machine: the start lock, the order in which
// waiting jobs are served, and the mark that a job was just stopped to free memory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gated } from './gate.mjs';
import { STATE_DIR } from './memory.mjs';
import { startTicks } from './scope.mjs';

const RUNTIME = process.env.XDG_RUNTIME_DIR || os.tmpdir();
// A test runs its guards beside the real ones: its own unit prefix gives it files of its own.
const OWN = (process.env.CLAUDE_KIT_UNIT_PREFIX ?? '').replace(/[^\w-]/g, '');
export const LOCK_DIR = path.join(RUNTIME, OWN ? `ckit-guard.${OWN}lock` : 'ckit-guard.lock');
const LOCK_STALE_MS = 30_000;
// A start on a machine that is short can take long; only a guard that hangs holds it this long.
const LOCK_HELD_STALE_MS = 120_000;
// A holder writes its pid right after taking the lock; until then the lock is not judged by it.
const LOCK_SETTLE_MS = 2000;
const SHED_MARK_KEPT_MS = 600_000;
export const SHED_COOLDOWN_MS = 3000;
// Memory is kept for a job once it has waited this long: until then smaller jobs that came
// later may start first, which keeps free memory from standing unused behind a large job.
export const PATIENCE_MS = 60_000;

let holdingLock = false;

// Jobs without a cgroup are known by notes in the state directory, so their queue lives there too.
function sharedBase(scoped) {
  return scoped ? path.join(RUNTIME, `ckit-guard${OWN ? `.${OWN}` : '.'}`) : `${STATE_DIR}/`;
}

export function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(LOCK_DIR);
    } catch (error) {
      // A runtime directory that cannot be written must not keep every job from starting.
      if (error.code !== 'EEXIST') return true;
      if (!lockIsStale() || !takeOver()) return false;
      continue;
    }
    holdingLock = true;
    try {
      fs.writeFileSync(path.join(LOCK_DIR, 'pid'), String(process.pid));
    } catch {
      // Held all the same; without its pid the lock is judged by its age alone.
    }
    return true;
  }
  return false;
}

export function releaseLock() {
  if (!holdingLock) return;
  holdingLock = false;
  // A lock that was taken over while this guard was slow belongs to another guard now.
  const holder = Number(readText(path.join(LOCK_DIR, 'pid')));
  if (holder > 0 && holder !== process.pid) return;
  remove(LOCK_DIR);
}

// A guard that died while it held the lock would otherwise stop every start for half a minute.
function lockIsStale(now = Date.now()) {
  const written = mtime(LOCK_DIR);
  const age = written === null ? 0 : now - written;
  if (age < LOCK_SETTLE_MS) return false;
  const holder = Number(readText(path.join(LOCK_DIR, 'pid')));
  if (holder > 0) return !answers(holder) || age >= LOCK_HELD_STALE_MS;
  return age >= LOCK_STALE_MS;
}

// Removing a stale lock is itself done by one guard at a time: two that removed it one after the
// other would take away the lock the first of them had just made.
function takeOver() {
  return gated(`${LOCK_DIR}.takeover`, () => {
    if (!lockIsStale()) return false;
    remove(LOCK_DIR);
    return true;
  });
}

function remove(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // Somebody else removed or replaced it in the same moment.
  }
}

// Each waiting guard leaves a file with what it needs. Once a job has waited for a while, a job
// that came later starts only when the memory covers both, so a large job is not overtaken forever.
export function openQueue(scoped) {
  const dir = `${sharedBase(scoped)}waiting`;
  const mine = path.join(dir, `${process.pid}.json`);
  const born = startTicks(process.pid);
  let since = null;

  const waiters = () => {
    let names;
    try {
      names = fs.readdirSync(dir).filter((name) => /^\d+\.json$/.test(name));
    } catch {
      return [];
    }
    const found = [];
    for (const name of names) {
      const file = path.join(dir, name);
      const entry = readJson(file);
      const pid = Number(name.slice(0, -5));
      const live = entry && answers(pid) && (entry.born == null || startTicks(pid) === entry.born);
      if (live) found.push({ ...entry, pid });
      // A file whose guard is gone, or one caught half-written, is cleared once it has aged.
      else if (Date.now() - (mtime(file) ?? 0) > LOCK_SETTLE_MS) fs.rmSync(file, { force: true });
    }
    return found;
  };

  return {
    waiters,
    // Written on every look, so a job that cannot be helped by waiting stops holding others back.
    // `around` are the jobs the waiting job was started in: they end after it has run.
    note({ needMB, label, hopeless = false, turn = false, around = [] }) {
      since ??= Date.now();
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const tmp = `${mine}.tmp`;
        const entry = { born, needMB, label, hopeless, turn, since, around };
        fs.writeFileSync(tmp, JSON.stringify(entry));
        fs.renameSync(tmp, mine);
      } catch {
        // Without its file a job is simply not waited for.
      }
    },
    // The running jobs another waiting job was started in.
    hosts() {
      const other = waiters().filter((entry) => entry.pid !== process.pid);
      return other.flatMap((entry) => (Array.isArray(entry.around) ? entry.around : []));
    },
    leave() {
      since = null;
      fs.rmSync(mine, { force: true });
    },
    aheadMB(now = Date.now()) {
      const at = since ?? now;
      const before = (entry) => entry.since < at || (entry.since === at && entry.pid < process.pid);
      const kept = (entry) => !entry.hopeless && now - entry.since >= PATIENCE_MS;
      return waiters()
        .filter((entry) => entry.pid !== process.pid && kept(entry) && before(entry))
        .reduce((sum, entry) => sum + (Number(entry.needMB) || 0), 0);
    },
  };
}

const shedFile = (scoped) => `${sharedBase(scoped)}stopped`;
const victimFile = (scoped, unit) =>
  path.join(`${sharedBase(scoped)}shed`, `${String(unit).replace(/[^\w.-]/g, '_')}.json`);

// One job is stopped at a time, by whichever runner sees the shortage first: the mark keeps the
// others from stopping a second job before the freed memory shows.
export function claimShed(scoped, { unit, why }, now = Date.now()) {
  const file = shedFile(scoped);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return false;
  }
  return gated(`${file}.gate`, () => {
    const before = readShed(scoped);
    const written = mtime(file);
    // A mark that cannot be read counts by its age, so a broken file never ends all stopping.
    const age = before ? now - before.at : written === null ? Infinity : Date.now() - written;
    if (age < SHED_COOLDOWN_MS) return false;
    const mark = JSON.stringify({ at: now, unit, why });
    writeWhole(file, mark);
    // The next stop overwrites the mark above, so the job's own runner is left one of its own.
    const own = victimFile(scoped, unit);
    try {
      fs.mkdirSync(path.dirname(own), { recursive: true, mode: 0o700 });
      for (const name of fs.readdirSync(path.dirname(own))) {
        const old = path.join(path.dirname(own), name);
        if (now - (mtime(old) ?? now) > SHED_MARK_KEPT_MS) remove(old);
      }
      writeWhole(own, mark);
    } catch {
      // The shared mark still tells, for as long as no other job is stopped.
    }
    return true;
  });
}

// Why a job was stopped. With a `unit` its own mark is read first, and removed by `forgetShed`.
export function readShed(scoped, unit = null) {
  const own = unit ? readJson(victimFile(scoped, unit)) : null;
  const mark = own ?? readJson(shedFile(scoped));
  return mark && Number.isFinite(mark.at) ? mark : null;
}

export const forgetShed = (scoped, unit) => remove(victimFile(scoped, unit));

function writeWhole(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function mtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function answers(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
