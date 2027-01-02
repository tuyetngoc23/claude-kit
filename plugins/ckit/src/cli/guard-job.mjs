// One job under the memory guard: wait until it fits, start it with a grant and follow it with
// the governor. Whether it then runs once more is decided by `runs` in guard-ending.mjs.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { governor } from '../lib/governor.mjs';
import {
  admission,
  blockedSample,
  budget as budgetOf,
  commandKey,
  enclosing,
  family,
  freeForJobs,
  headroom,
  isBatch,
  isLongRunning,
  swapCredit,
  yieldsTo,
} from '../lib/grant.mjs';
import { idleWatch } from '../lib/idle.mjs';
import { onPath } from '../lib/installs.mjs';
import {
  forgetJob,
  groupsInside,
  guardJobs,
  noteJob,
  partsOf,
  plainJobs,
  stopJobs,
} from '../lib/jobs.mjs';
import {
  budgetKey,
  configuredBudget,
  floorOf,
  formatMB,
  legacyPeak,
  readMemory,
  readPressure,
  readUse,
  recordUse,
  sessionTag,
} from '../lib/memory.mjs';
import { acquireLock, claimShed, openQueue, releaseLock } from '../lib/queue.mjs';
import { ROOT, sessionIdFromEnv } from '../lib/root.mjs';
import {
  assertLimits,
  cgroupDir,
  descendants,
  describe,
  escapedProcesses,
  expectedCgroupDir,
  forgetUnit,
  isAvailable,
  isLoaded,
  killProcesses,
  killScope,
  liftOrphans,
  living,
  machinePressureFile,
  procCount,
  psRows,
  readJob,
  readMB,
  readOomEvents,
  readStall,
  recapture,
  scopePids,
  setOomGroup,
  siblingScopes,
  startScope,
  startTicks,
  stopScope,
  unitName,
  writeGrant,
} from '../lib/scope.mjs';
import { blockedStop, ending, runs, shedStop, starved } from './guard-ending.mjs';

const POLL_MS = 1000;
const WAIT_POLL_MS = 5000;
// The start lock is held for a moment only, so a guard that found it taken looks again soon.
const LOCK_POLL_MS = 250;
const PROGRESS_MS = 30_000;
const DEFAULT_WAIT_S = 600;
const HOPELESS_WAIT_S = 60;
const CONSUMERS_SHOWN = 4;
const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
const MAC_APP = /^\/(?:[^/]+\/)*?([^/]+)\.app\/Contents\//;
// A long-running job has reached its working size by then; that is what its next start asks for.
const WARM_MS = 60_000;
const YIELD_LOOK_MS = 5000;
const ORPHAN_LOOK_MS = 5000;
const UNLOAD_WAIT_MS = 3000;
// The journal is asked about a run from up to two seconds before its start, and a job's runs
// share a unit name: this far apart, the kernel's kill of one run is not read as the next one's.
const APART_MS = 2000;
const DRAIN_MS = 1500;
const DRAINED_MB = 32;
const PLAIN_JOBS_FOR_MS = 2000;
const SEEK_CGROUP_MS = 2000;
const AROUND_MS = 1500;
const VERDICT_EVERY_MS = 1000;
// Chrome leaves the cgroup right after its start, so that is when it is looked for most often.
const CAPTURE_SOON_MS = 30_000;
// Set to a file, every tick and event of the runner is appended to it, for measuring the guard.
const TRACE = process.env.CLAUDE_KIT_GUARD_TRACE;

export async function runJob(opts, usage) {
  // A word before `--` used to be run as the command, which hid it from the hooks that read it.
  if (opts.stray.length) {
    console.error(
      `memory-guard: unexpected "${opts.stray[0]}"; put the command after "--" or in --shell '<command>'.`,
    );
    return 2;
  }
  const argv = opts.shell != null ? [shellBin(), '-c', opts.shell] : opts.argv;
  if (!argv.length) return usage();
  const label = opts.label || 'default';
  const config = loadConfig();
  const scoped = isAvailable();
  // The Bash tool carries the session id, so a job started without --session is still this session's.
  const session8 = sessionTag(opts.session ?? sessionIdFromEnv());
  const job = {
    argv,
    label,
    opts,
    scoped,
    session8,
    unit: scoped ? unitName(session8, label, process.pid) : `plain-${process.pid}`,
    settings: config.memoryGuard ?? {},
    configured: configuredBudget(config, label),
    capKey: budgetKey(config, label),
    floorMB: floorOf(config),
    command: commandKey(argv),
    waitSeconds: opts.wait ?? DEFAULT_WAIT_S,
  };
  const queue = openQueue(scoped);
  // On before the wait: a signal while the job queues or its scope is set up must not leave the
  // start lock, a place in the queue or a scope behind.
  const live = { stop: () => 0 };
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP'])
    process.on(name, () => {
      live.stop();
      queue.leave();
      releaseLock();
      process.exit(128 + SIGNALS[name]);
    });
  const again = isBatch(label) ? Math.max(0, Number(job.settings.requeue ?? 1) || 0) : 0;
  return runs(
    job,
    { again, waitMs: job.waitSeconds * 1000 },
    {
      budget: (killedAtMB) => budgetFor(job, killedAtMB),
      wait: (budget, leftMs) => waitForMemory(job, budget, queue, leftMs),
      run: (budget) => attempt(job, budget, queue, live),
      free: (killedAtCap) => freeUnit(job, killedAtCap),
    },
  );
}

// Read again for every run: a run that was held at its grant has raised what the next one asks
// for, and one the kernel killed at the cap `killedAtMB` is followed by a run above that cap.
function budgetFor({ label, opts, configured, capKey, settings, floorMB, command }, killedAtMB) {
  const overrides = {
    reserve: opts.reserve ?? configured.reserve,
    cap: opts.cap ?? configured.cap,
    floorMB,
    mode: settings.reserve,
    legacyPeakMB: legacyPeak(label),
    killedAtMB,
  };
  const set = opts.cap != null ? '--cap' : `memoryGuard.budgets.${capKey}.cap`;
  return {
    ...budgetOf(label, overrides, readUse(label, command), readMemory().totalMB),
    // Where a cap was set by somebody. The guard chose every other cap, and may raise it.
    capFrom: overrides.cap != null ? set : null,
  };
}

// The unit of a run that was just stopped keeps its name for a moment, and one that ended as
// failed keeps it until systemd is told to forget it.
async function freeUnit({ scoped, unit }, killedAtCap) {
  if (!scoped) return;
  const from = Date.now();
  await until(() => !isLoaded(unit), UNLOAD_WAIT_MS);
  if (isLoaded(unit)) forgetUnit(unit);
  if (killedAtCap) await sleep(Math.max(0, APART_MS - (Date.now() - from)));
}

async function attempt(job, budget, queue, live) {
  const { label, session8, scoped, unit, opts, settings } = job;
  const startedAt = Date.now();
  const availableAtStart = readMemory().availableMB;
  const env = childEnv(budget, unit, label);
  const inner = lowPriority(job.argv);
  const born = startTicks(process.pid);
  let child;
  let exited;
  let dir = null;
  // Without a cgroup a job is its process group, what still hangs under it in another group and,
  // where /proc shows the marker, what left both.
  const stopPlain = () => {
    const tree = jobProcesses(child.pid).map((row) => row.pid);
    const killed = killGroup(child.pid);
    forgetJob(unit);
    // A job started inside this one leads a group of its own, and its runner may have died
    // with this job's group: nobody else would end what it ran.
    const parts = stopJobs(partsOf(unit));
    const inParts = parts.reduce((sum, part) => sum + part.killed, 0);
    const left = [...new Set([...living(tree), ...escapedProcesses(unit)])];
    return killed + inParts + killProcesses(left);
  };
  // The start lock is let go whatever becomes of the start: held on, it would stop every job.
  try {
    if (scoped) {
      child = startScope({
        unit,
        description: describe({
          reserve: budget.needMB,
          label,
          session: session8,
          runner: process.pid,
          repo: path.basename(ROOT),
          ...(born ? { born } : {}),
        }),
        capMB: budget.capMB,
        grantMB: budget.needMB,
        argv: inner,
        env,
        cwd: process.cwd(),
      });
      live.stop = () => stopScope(unit, dir ?? cgroupDir(unit), { runner: process.pid });
      exited = exitOf(child);
      dir = await waitForCgroup(unit, child);
      if (dir) setOomGroup(dir);
    } else {
      child = spawn(inner[0], inner.slice(1), { stdio: 'inherit', env, detached: true });
      live.stop = stopPlain;
      exited = exitOf(child);
      // Written before the start lock is let go, so the next guard in line counts this job.
      if (child.pid)
        noteJob({
          unit,
          label,
          session8,
          reserveMB: budget.needMB,
          repo: path.basename(ROOT),
          runner: process.pid,
          born,
          around: enclosing(),
          group: child.pid,
          groupBorn: startTicks(child.pid),
        });
    }
  } finally {
    releaseLock();
  }
  console.log(
    `memory-guard: ${label} started · ${scoped ? `granted ${formatMB(budget.needMB)} (cap ${formatMB(budget.capMB)})` : `holds back ${formatMB(budget.needMB)}`} · available ${formatMB(availableAtStart)} · ${scoped ? `scope ${unit}` : 'no cgroup cap (systemd user manager unavailable)'}`,
  );
  const idleOf = (found) => idleFor(opts, label, settings, found);
  const watched = await watch({ job, budget, queue, child, dir, exited, idleOf, live });
  const { result, stats, state } = watched;
  dir = watched.dir;
  // A job that was stopped or killed is still being taken apart: what it holds in that moment
  // is no leftover, and the summary would show memory as gone that is back a moment later.
  if (dir && (stats.memory || result.signal === 'SIGKILL'))
    await until(() => !(readMB(dir, 'memory.current') > DRAINED_MB), DRAIN_MS);
  const heldMB = dir ? (readMB(dir, 'memory.current') ?? 0) : 0;
  let killed = 0;
  if (!scoped) killed = stopPlain();
  else if (dir && procCount(dir) > 0) killed = stopScope(unit, dir, { runner: process.pid }).killed;
  else killed = killProcesses(escapedProcesses(unit));
  live.stop = () => 0;
  const exitCode = result.status ?? 128 + (SIGNALS[result.signal] ?? 0);
  const peakMB = dir ? state.peakMB : stats.rssPeakMB;
  const { memory, exceeded } = ending({ job, budget, startedAt, result, exitCode, stats, state });
  trace({
    unit,
    ended: { exitCode, signal: result.signal, ...stats, memory: memory?.kind, exceeded },
  });
  if (starved(memory, state)) recordUse(label, job.command, blockedSample(label, state.highestMB));
  // Only a run that came through tells what the job needs. A job that stays up was measured
  // after its first minute, so its end counts only for what it has grown since.
  else if (!memory && exitCode === 0 && peakMB > watched.warmMB)
    recordUse(label, job.command, peakMB);
  return {
    exitCode,
    memory,
    exceeded,
    peakMB,
    grantedMB: dir ? state.highestMB : null,
    heldMB,
    killed,
    seconds: Math.round((Date.now() - startedAt) / 1000),
    availableAtStart,
    availableAfter: readMemory().availableMB,
  };
}

// A headless browser is stopped once no debugger has been attached for a while, and `ckit serve`
// passes --idle for a dev server. A browser run without a debugging port is left to end by itself.
function idleFor(opts, label, settings, dir) {
  const browser = label === 'chrome';
  const seconds = opts.idle ?? (browser ? (settings.idleSeconds?.chrome ?? 0) : 0);
  if (!(seconds > 0)) return null;
  const pids = () => [...new Set([...descendants(process.pid), ...(dir ? scopePids(dir) : [])])];
  return {
    seconds,
    watch: idleWatch({
      seconds,
      pids,
      file: opts.idleFile,
      // A page that animates spends CPU with nobody driving the browser, so only a server's counts.
      cpuDir: browser ? null : dir,
      needsPort: browser,
    }),
  };
}

async function waitForMemory(job, budget, queue, budgetMs) {
  const hopelessSeconds = job.settings.hopelessWaitSeconds ?? HOPELESS_WAIT_S;
  const startedAt = Date.now();
  let lastProgress = -PROGRESS_MS;
  let hopelessSince = null;
  const done = (ok) => {
    queue.leave();
    return { ok, ms: Date.now() - startedAt };
  };
  for (;;) {
    const verdict = check(job, budget, queue);
    if (verdict.ok && acquireLock()) {
      const sure = check(job, budget, queue);
      if (sure.ok) {
        if (sure.kind === 'alone') console.log(aloneLine(job.label, budget.needMB, sure));
        if (sure.kind === 'inside') console.log(insideLine(job.label, budget.needMB, sure));
        if (sure.kind === 'first') console.log(firstLine(job.label, sure));
        return done(true);
      }
      releaseLock();
    }
    const reason = verdict.ok ? 'another guard is starting a job' : verdict.reason;
    const beside = verdict.running.length ? `; running: ${holders(verdict.running)}` : '';
    const apart = verdict.hosting.length ? `; not waited for: ${waitsItself(verdict.hosting)}` : '';
    const running = `${beside}${apart}`;
    const elapsed = Date.now() - startedAt;
    hopelessSince = verdict.hopeless ? (hopelessSince ?? Date.now()) : null;
    const hopelessFor = hopelessSince === null ? 0 : Date.now() - hopelessSince;
    const hopelessLeft =
      hopelessSeconds > 0 && hopelessSince !== null
        ? hopelessSeconds * 1000 - hopelessFor
        : Infinity;
    if (hopelessLeft <= 0) {
      console.error(
        `memory-guard: gave up after ${Math.round(elapsed / 1000)}s: ${reason}, and no ${verdict.inside.length ? 'other ' : ''}running job will give that much back${running}. Largest users of memory: ${consumers()}. ${retryAdvice(verdict.hosting)}`,
      );
      return done(false);
    }
    if (elapsed >= budgetMs) {
      console.error(
        `memory-guard: gave up after ${job.waitSeconds}s waiting for memory (${reason})${running}. Wait for those jobs, run release, or ask the user to free memory.`,
      );
      return done(false);
    }
    // The others see what this job waits for: those behind it keep its memory, an unused server
    // makes way for it.
    if (!verdict.ok)
      queue.note({
        needMB: budget.needMB,
        label: job.label,
        hopeless: verdict.hopeless,
        turn: verdict.kind === 'turn',
        around: enclosing(),
      });
    if (elapsed - lastProgress >= PROGRESS_MS) {
      console.log(`memory-guard: waiting for memory (${reason})${running}`);
      lastProgress = elapsed;
    }
    const left = Math.min(budgetMs - elapsed, hopelessLeft);
    await sleep(Math.max(200, Math.min(verdict.ok ? LOCK_POLL_MS : WAIT_POLL_MS, left)));
  }
}

// A job in which a job of its own waits is named apart: it runs, and yet nobody waits for it.
const hostNames = (hosting) => [...new Set(hosting.map((job) => job.label))].join(', ');
const waitsItself = (hosting) =>
  `${hostNames(hosting)}, which ${hosting.length > 1 ? 'wait' : 'waits'} for a job of ${hosting.length > 1 ? 'their' : 'its'} own`;

// A job that was not waited for ends once its own part has run: then a new run may find room.
const retryAdvice = (hosting) =>
  hosting.length
    ? `Waiting will not help: run it again once ${hostNames(hosting)} ${hosting.length > 1 ? 'have' : 'has'} ended, tell the user what to close, or narrow the job.`
    : 'Waiting or retrying will not help; tell the user what to close, or narrow the job.';

// Said at such a start, so that whoever reads the run sees why it began with less room than
// it asked for.
const aloneLine = (label, needMB, { freeForJobsMB, running, inside, hosting }) => {
  const part = inside.length ? `, it is a part of ${inside.at(-1).label} (the job it runs in)` : '';
  const beside = running.length ? 'only jobs that stay up run beside it' : 'no other job runs';
  const but = hosting.length ? `, apart from ${waitsItself(hosting)}` : '';
  return `memory-guard: ${label} starts on the system's verdict: it needs ${formatMB(needMB)} and the numbers leave ${formatMB(freeForJobsMB)} for jobs, but the system reports its memory as normal${part} and ${beside}${but}`;
};

// Said when a job fits only because the room kept for the job it runs in is not held against it.
const insideLine = (label, needMB, { freeForJobsMB, inside, hosting }) => {
  const outer = inside.at(-1).label;
  const too = hosting.length ? `, nor is that kept for ${waitsItself(hosting)}` : '';
  return `memory-guard: ${label} starts as a part of ${outer}, the job it runs in: it needs ${formatMB(needMB)}, and the room kept for ${outer} is not held against it${too}, which leaves ${formatMB(freeForJobsMB)} for jobs`;
};

// Said when only the queue stood in its way: a job that waits may wait for the job it runs in.
const firstLine = (label, { inside }) =>
  `memory-guard: ${label} starts as a part of ${inside.at(-1).label}, the job it runs in, and so before the jobs that have waited longer for memory`;

// Summed per program: the sum counts shared pages more than once, which is fine for naming the
// few programs worth closing.
export function consumers(rows = psRows(), shown = CONSUMERS_SHOWN) {
  const totals = new Map();
  for (const row of rows) {
    // A macOS application runs from inside its bundle, whose name may hold spaces.
    const name =
      MAC_APP.exec(row.args)?.[1] || path.basename(row.args.split(/\s+/)[0] ?? '') || '?';
    totals.set(name, (totals.get(name) ?? 0) + row.rssMB);
  }
  return [...totals]
    .sort((a, b) => b[1] - a[1])
    .slice(0, shown)
    .map(([name, mb]) => `${name} ${formatMB(mb)}`)
    .join(', ');
}

function check(job, budget, queue) {
  const mem = readMemory();
  const psi = readPressure();
  const running = guardJobs(job.scoped).filter((scope) => scope.runner !== process.pid);
  const around = enclosing();
  // Only a job that is a part of another reads which jobs a waiting job was started in.
  const hosts = around.length ? queue.hosts() : [];
  const creditMB = swapCredit({ ...mem, some10: psi.some10, setting: job.settings.swapCredit });
  const verdict = admission({
    availableMB: mem.availableMB,
    full10: psi.full10,
    level: psi.level,
    running,
    needMB: budget.needMB,
    floorMB: job.floorMB,
    creditMB,
    aheadMB: queue.aheadMB(),
    around,
    hosts,
  });
  // The jobs this one runs in are named apart, and so are those it does not wait for.
  const { inside, hosting, others } = family(running, around, hosts);
  return { ...verdict, inside, hosting, running: others };
}

// ionice and choom are Linux-only and a minimal system may lack nice; none may keep a job from
// starting. choom makes the job the first to go if the kernel itself ever has to kill for memory.
export function lowPriority(argv, has = onPath) {
  const prefix = has('nice') ? ['nice', '-n', '10'] : [];
  if (has('ionice')) prefix.push('ionice', '-c', '2', '-n', '7');
  if (has('choom')) prefix.push('choom', '-n', '800', '--');
  return [...prefix, ...argv];
}

// Listeners go on right after spawn: a job that ends while the cgroup is still being looked up
// would otherwise emit 'exit' with nobody listening and the guard would wait forever.
function exitOf(child) {
  return new Promise((resolve) => {
    child.on('exit', (status, signal) => resolve({ status, signal }));
    child.on('error', (error) => {
      console.error(`memory-guard: could not start the job: ${error.message}`);
      resolve({ status: 1, signal: null });
    });
  });
}

// Follows the job until it ends. The governor is asked several times a second while the job is
// near its grant; what costs a process (ps, the idle watch) is looked at once a second at most.
async function watch({ job, budget, queue, child, dir: firstDir, exited, idleOf, live }) {
  const { label, unit, scoped } = job;
  const stats = {
    rssPeakMB: 0,
    rawPeakMB: 0,
    oomKills: 0,
    ownOoms: 0,
    capHits: null,
    memory: null,
  };
  const around = [];
  const startedAt = Date.now();
  let dir = firstDir;
  let idle = idleOf(dir);
  // The cgroup around the job outlives it. What it counted since a look well before the last
  // one covers the job's last moments, also when a look fell between the kill and its news.
  const lookAround = () => {
    const outer = dir ? readOomEvents(path.dirname(dir)) : null;
    if (!outer) return;
    const at = Date.now();
    around.push({ at, hits: outer.own });
    const base = around.findLast((look) => at - look.at >= AROUND_MS) ?? around[0];
    stats.capHits = outer.own - base.hits;
    while (around.length > 2 && at - around[1].at >= AROUND_MS) around.shift();
  };
  // A job can be over before the first look at it: this one is what its end is compared with.
  lookAround();
  const killNow = () => {
    if (dir) return killScope(dir);
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The job has ended by itself.
    }
    return true;
  };
  const govern = () =>
    governor({
      unit,
      label,
      capMB: budget.capMB,
      grantMB: budget.needMB,
      floorMB: job.floorMB,
      enforced: Boolean(dir),
      read: {
        job: () => readJob(dir),
        machine: machineReader(dir),
        jobs: dir ? () => siblingScopes(dir) : plainVictims(),
        free: () => freeNow(dir, job, queue),
      },
      act: {
        assert: (grantMB) => assertLimits(dir, grantMB, budget.capMB),
        setGrant: (grantMB) => writeGrant(dir, grantMB, budget.capMB),
        lock: acquireLock,
        unlock: releaseLock,
        claimShed: (victim, why) => claimShed(scoped, { unit: victim.unit, why }),
        kill: (victim) => (victim.dir ? killScope(victim.dir) : killNow()),
      },
    });
  let gov = govern();
  let soughtAt = -Infinity;
  // systemd's answer came too late for the start. The scope has its grant all the same, and
  // nobody would raise it: its cgroup is looked for until it is found.
  const seek = (at) => {
    if (at - soughtAt < SEEK_CGROUP_MS) return;
    soughtAt = at;
    const found = expectedCgroupDir(unit) ?? cgroupDir(unit);
    if (!found || !fs.existsSync(found)) return;
    dir = found;
    setOomGroup(dir);
    gov = govern();
    idle = idleOf(dir);
    lookAround();
  };
  const onEvent = (event) => {
    trace({ unit, ...event });
    if (event.type === 'blocked') {
      stats.memory = blockedStop(event.grantMB);
      killNow();
    } else if (event.type === 'shed' && event.own) stats.memory = shedStop(event.why);
  };
  const measure = () => {
    if (dir) {
      stats.rawPeakMB = Math.max(stats.rawPeakMB, readMB(dir, 'memory.peak') ?? 0);
      const ooms = readOomEvents(dir);
      if (ooms && ooms.kills >= stats.oomKills)
        Object.assign(stats, { oomKills: ooms.kills, ownOoms: ooms.own });
      lookAround();
    } else stats.rssPeakMB = Math.max(stats.rssPeakMB, jobRssMB(child.pid, unit));
  };
  let stopping = false;
  let warmNoted = false;
  let warmMB = 0;
  let capturedAt = -Infinity;
  let orphansAt = -Infinity;
  let yieldLookAt = -Infinity;
  // Stops the job when it has gone unused: for good after its idle time, sooner when a job that
  // ends by itself has been waiting for memory.
  const unused = (at) => {
    const idleSeconds = idle.watch.idleSeconds();
    const ports = idle.watch.ports();
    const where = ports.length
      ? `nothing connected to port ${ports.join(', ')}`
      : 'it listens on no port';
    if (idleSeconds >= idle.seconds) {
      console.log(
        `memory-guard: ${label} was not used for ${idle.seconds}s (${where}) and is stopped to free memory. Start it again when it is needed.`,
      );
    } else {
      if (at - yieldLookAt < YIELD_LOOK_MS) return;
      yieldLookAt = at;
      const waiter = yieldsTo({ idleSeconds, waiters: queue.waiters(), now: at, unit });
      if (!waiter) return;
      console.log(
        `memory-guard: ${label} was not used for ${Math.round(idleSeconds)}s (${where}) and ${waiter.label} has waited ${Math.round((at - waiter.since) / 1000)}s for memory, so it is stopped to make room. Start it again when it is needed.`,
      );
    }
    stopping = true;
    live.stop();
  };
  const slow = (at) => {
    if (scoped && !dir) seek(at);
    measure();
    const age = at - startedAt;
    // The browser process blanks its environment, so it is known only by its place under the runner.
    if (dir && label === 'chrome' && at - capturedAt >= (age < CAPTURE_SOON_MS ? 2000 : 15_000)) {
      capturedAt = at;
      const members = new Set(scopePids(dir));
      recapture(
        dir,
        descendants(process.pid).filter((pid) => !members.has(pid)),
      );
    }
    if (dir && at - orphansAt >= ORPHAN_LOOK_MS) {
      orphansAt = at;
      liftOrphans(dir);
    }
    if (!warmNoted && isLongRunning(label) && age >= WARM_MS) {
      warmNoted = true;
      // The highest so far, not this moment's: a browser run may just have closed its browser.
      warmMB = dir ? gov.state().peakMB : stats.rssPeakMB;
      recordUse(label, job.command, warmMB);
    }
    if (idle && !stopping) unused(at);
  };
  let timer = null;
  let over = false;
  // The first slow look comes a second after the start: a server has opened its port by then.
  let slowAt = startedAt;
  const tick = () => {
    if (over) return;
    let delayMs = POLL_MS;
    try {
      const turn = gov.tick();
      delayMs = turn.delayMs;
      turn.events.forEach(onEvent);
      const at = Date.now();
      if (TRACE) trace({ unit, ...gov.state() });
      if (at - slowAt >= POLL_MS) {
        slowAt = at;
        slow(at);
      }
    } catch (error) {
      // A reading that failed must not take the runner down and leave the job without one.
      trace({ unit, error: String(error?.stack ?? error) });
    }
    if (!over) timer = setTimeout(tick, delayMs);
  };
  tick();
  try {
    const result = await exited;
    return { result, stats, state: gov.state(), dir, warmMB };
  } finally {
    over = true;
    clearTimeout(timer);
    measure();
  }
}

// Where swap cannot be read (macOS) low memory proves nothing: the machine is judged by the
// verdict its system gives. That costs a process, so it is asked for once a second at most.
function machineReader(dir) {
  if (readMemory().swapFreeMB == null) {
    let readAt = -Infinity;
    let sample = null;
    return () => {
      const at = Date.now();
      if (at - readAt >= VERDICT_EVERY_MS) {
        readAt = at;
        sample = { availableMB: null, level: readPressure().level };
      }
      return sample;
    };
  }
  const file = machinePressureFile(dir);
  return () => {
    const { availableMB, swapFreeMB, swapTotalMB } = readMemory();
    return { availableMB, swapFreeMB, swapTotalMB, fullUs: readStall(file)?.fullUs ?? null };
  };
}

// Without a cgroup the jobs come from `ps`, which a machine that is short should not start on
// every tick. Nothing holds such a job at a grant, so none is given.
function plainVictims() {
  let readAt = -Infinity;
  let jobs = [];
  return () => {
    const at = Date.now();
    if (at - readAt < PLAIN_JOBS_FOR_MS) return jobs;
    readAt = at;
    // Without a cgroup only its own runner stops a job, so one whose runner is gone is no choice.
    const stoppable = plainJobs().filter((job) => job.runnerAlive);
    jobs = stoppable.map((job) => ({
      unit: job.unit,
      label: job.label,
      grantMB: null,
      capMB: null,
      usedMB: job.currentMB,
      bornMs: at - job.ageS * 1000,
    }));
    return jobs;
  };
}

// What is free for jobs right now, read without starting a process. A job held at its grant
// raises the pressure reading by itself, so pressure does not lower the swap credit here.
function freeNow(dir, { floorMB, settings }, queue) {
  const mem = readMemory();
  const creditMB = swapCredit({ ...mem, setting: settings.swapCredit });
  // As at its start, the room kept for the jobs this one runs in is not held against it.
  const around = enclosing();
  const hosts = around.length ? queue.hosts() : [];
  const running = family(siblingScopes(dir), around, hosts).others;
  return freeForJobs({ availableMB: mem.availableMB, creditMB, floorMB, running }) ?? Infinity;
}

function trace(entry) {
  if (!TRACE) return;
  try {
    fs.appendFileSync(TRACE, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
  } catch {
    // Measuring must never get in the way of the job.
  }
}

async function waitForCgroup(unit, child) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    const dir = expectedCgroupDir(unit) ?? cgroupDir(unit);
    if (dir && fs.existsSync(dir)) return dir;
    await sleep(50);
  }
  return null;
}

function childEnv(budget, unit, label) {
  const env = { ...process.env, CLAUDE_KIT_GUARD_UNIT: unit, CLAUDE_KIT_GUARD_LABEL: label };
  // A job started from inside this one reads here every job it is a part of.
  env.CLAUDE_KIT_GUARD_CHAIN = [...enclosing(), unit].join(',');
  if (!/max-old-space-size/.test(env.NODE_OPTIONS ?? ''))
    env.NODE_OPTIONS =
      `${env.NODE_OPTIONS ?? ''} --max-old-space-size=${Math.floor(budget.capMB * 0.7)}`.trim();
  if (!env.NG_BUILD_MAX_WORKERS) env.NG_BUILD_MAX_WORKERS = '3';
  return env;
}

function shellBin() {
  const shell = process.env.SHELL ?? '';
  return /\/(bash|zsh)$/.test(shell) ? shell : 'bash';
}

function killGroup(pid) {
  const members = psGroup(pid);
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    return 0;
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && psGroup(pid).length)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    return members.length;
  }
  return members.length;
}

// One -o per column is the POSIX spelling; some ps read a joined list after "=" as one header.
// A process in state Z has ended and only waits for its parent, which may be this very one.
function processes() {
  const columns = ['pid=', 'ppid=', 'pgid=', 'rss=', 'stat='].flatMap((name) => ['-o', name]);
  const run = spawnSync('ps', ['-A', ...columns], { encoding: 'utf8' });
  return (run.stdout ?? '')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([, , , , state]) => state && !state.startsWith('Z'))
    .map((fields) => fields.slice(0, 4).map(Number))
    .map(([pid, ppid, group, rssKB]) => ({ pid, ppid, group, rssKB }))
    .filter(({ pid }) => pid !== process.pid);
}

const psGroup = (pgid) => processes().filter((row) => row.group === pgid);

// A job without a cgroup: its process group, and what hangs under it in groups of their own,
// as the browser of a test runner does. `apart` are groups that are left out with all below.
function jobProcesses(pgid, apart = []) {
  const rows = processes().filter((row) => !apart.includes(row.group));
  // Hung under a root that no process has, the members of the group take one walk together.
  const tree = rows.map((row) => (row.group === pgid ? { ...row, ppid: -1 } : row));
  const found = new Set(descendants(-1, tree));
  return rows.filter((row) => found.has(row.pid));
}

// A job started inside this one is measured by its own runner, as a scope of its own is on Linux.
const jobRssMB = (pgid, unit) =>
  Math.round(
    jobProcesses(pgid, groupsInside(unit)).reduce((sum, row) => sum + row.rssKB, 0) / 1024,
  );

// What each running job uses and holds, for the status line and for a job that waits.
export function holders(running) {
  return running
    .map((job) => {
      const who = `${job.label} by session ${job.session8}${job.repo ? ` (${job.repo})` : ''}`;
      const gone = job.runnerAlive ? '' : ', runner gone';
      if (job.plain) {
        const released = headroom(job) === 0 && job.reserveMB > (job.currentMB ?? 0);
        return `${who}: ${formatMB(job.currentMB)} now / ${formatMB(job.reserveMB)} reserved${released ? ' (no longer held back)' : ''}${gone}`;
      }
      const held = job.managed
        ? `${formatMB(job.grantMB)} granted (cap ${formatMB(job.capMB)})`
        : `cap ${formatMB(job.capMB)}, no grant (started by an older ckit)`;
      return `${who}: ${formatMB(job.usedMB ?? job.currentMB)} used / ${held}${gone}`;
    })
    .join(', ');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(done, waitMs) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && !done()) await sleep(100);
}
