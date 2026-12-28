// Without systemd no scope lists the running jobs, so each runner leaves a note of itself: what
// it runs, for which session, how much it holds back. The notes stand in for the scopes.
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './root.mjs';
import {
  descendants,
  endRunners,
  isAvailable,
  killProcesses,
  listGuardScopes,
  living,
  psRows,
  startTicks,
  stopScope,
} from './scope.mjs';

export const JOBS_DIR = path.join(STATE_DIR, 'jobs');
const NOTE = /^(plain-\d+)\.json$/;
// A runner ends its job within a moment, six seconds at most. The wait and the kill that follows
// it stay inside the ten seconds a SessionEnd hook is given.
const RUNNER_WAIT_MS = 6000;

const noteFile = (unit) => path.join(JOBS_DIR, `${unit}.json`);

// The note never holds the command: it may carry secrets, and other sessions read this file.
// A job runs the same without its note, so a state directory that cannot be written stops nothing.
export function noteJob(job) {
  try {
    fs.mkdirSync(JOBS_DIR, { recursive: true, mode: 0o700 });
    const tmp = `${noteFile(job.unit)}.tmp`;
    const text = `${JSON.stringify({ ...job, startedAt: Date.now() })}\n`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, noteFile(job.unit));
    return true;
  } catch {
    return false;
  }
}

export function forgetJob(unit) {
  try {
    fs.rmSync(noteFile(unit), { force: true });
    return true;
  } catch {
    return false;
  }
}

export const notedSession = (runner) => readNote(`plain-${runner}`)?.session8 ?? null;

function readNote(unit) {
  try {
    return { ...JSON.parse(fs.readFileSync(noteFile(unit), 'utf8')), unit };
  } catch {
    return null;
  }
}

function readNotes() {
  try {
    return fs
      .readdirSync(JOBS_DIR)
      .map((name) => NOTE.exec(name)?.[1])
      .filter(Boolean)
      .map(readNote)
      .filter(Boolean);
  } catch {
    return [];
  }
}

// The jobs the guard knows of: systemd scopes where a user manager runs, runners' notes elsewhere.
export const guardJobs = (scoped = isAvailable()) => (scoped ? listGuardScopes() : plainJobs());

// In the shape of listGuardScopes(), so that admission, status and release read both alike. A job
// lasts while its runner lives, or the process that led its group; after both the note is cleared.
export function plainJobs({
  alive = living,
  ticks = startTicks,
  rows = psRows,
  now = Date.now(),
} = {}) {
  const notes = readNotes();
  if (!notes.length) return [];
  const table = rows();
  const rss = new Map(table.map((row) => [row.pid, row.rssMB]));
  const same = (pid, born) =>
    pid > 1 && alive([pid]).length > 0 && (born == null || ticks(pid) === born);
  const jobs = [];
  for (const note of notes) {
    const runnerAlive = same(note.runner, note.born);
    const leaderAlive = note.groupBorn != null && same(note.group, note.groupBorn);
    if (!runnerAlive && !leaderAlive) {
      forgetJob(note.unit);
      continue;
    }
    // The job is the process that led its group and what came of it. Whatever else runs below
    // the runner is a helper of its own (`lsof`, `ps`), there at one look and gone at the next.
    const pids = leaderAlive
      ? [note.group, ...descendants(note.group, table)]
      : descendants(note.runner, table);
    jobs.push({
      unit: note.unit,
      dir: null,
      plain: true,
      label: note.label ?? '?',
      session8: note.session8 ?? '?',
      reserveMB: Number(note.reserveMB) || 0,
      runner: note.runner,
      repo: note.repo ?? '',
      born: note.born ?? null,
      // The jobs this one was started in: it is stopped when one of them ends.
      around: Array.isArray(note.around) ? note.around : [],
      group: leaderAlive ? note.group : 0,
      pids,
      ageS: Math.max(0, Math.round((now - (Number(note.startedAt) || now)) / 1000)),
      currentMB: pids.reduce((sum, pid) => sum + (rss.get(pid) ?? 0), 0),
      runnerAlive,
    });
  }
  return jobs;
}

// The process groups of the jobs that were started inside `unit`: each is measured by itself.
export const groupsInside = (unit) =>
  readNotes()
    .filter((note) => Array.isArray(note.around) && note.around.includes(unit))
    .map((note) => note.group);

// The jobs that were started inside `unit` and end with it. The notes are read first: only one
// that names the unit is worth the look at the processes that `plainJobs` takes.
export function partsOf(unit) {
  const names = (note) => Array.isArray(note.around) && note.around.includes(unit);
  return readNotes().some(names) ? plainJobs().filter(names) : [];
}

// Runners are told to end together, so that several jobs take no longer to stop than one.
export function stopJobs(jobs) {
  const runners = jobs.filter((job) => job.plain && job.runnerAlive).map((job) => job.runner);
  if (runners.length) endRunners(runners, RUNNER_WAIT_MS);
  return jobs.map((job) => ({
    job,
    killed: job.plain ? stopPlain(job) : stopScope(job.unit, job.dir, job).killed,
  }));
}

// A live runner has stopped its own job by now. What a dead one left is known by the process that
// led the job's group, so the group is killed only while that leader is still the same process.
function stopPlain(job) {
  const left = job.runnerAlive ? [job.runner, ...job.pids] : job.pids;
  killProcesses(job.group > 1 && !job.runnerAlive ? [-job.group, ...left] : left);
  forgetJob(job.unit);
  return job.pids.length;
}
