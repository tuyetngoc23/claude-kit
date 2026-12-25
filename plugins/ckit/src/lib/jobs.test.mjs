// Run: node --test src/lib/jobs.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-jobs-')));
process.env.CLAUDE_KIT_STATE_DIR = state;
process.env.CLAUDE_KIT_NO_SYSTEMD = '1';
const jobs = await import('./jobs.mjs');
const scope = await import('./scope.mjs');
after(() => fs.rmSync(state, { recursive: true, force: true }));

const noted = () => fs.readdirSync(jobs.JOBS_DIR);
const exitOf = (child) => new Promise((resolve) => child.on('exit', resolve));
const NOTE = {
  unit: 'plain-4242',
  label: 'tests',
  session8: 'aaaaaaaa',
  reserveMB: 800,
  repo: 'app',
  runner: 4242,
  born: 'runner-start',
  group: 4300,
  groupBorn: 'leader-start',
};
const row = (pid, ppid, rssMB) => ({ pid, ppid, uid: 1, rssMB, args: 'x' });
const rows = () => [row(4242, 1, 30), row(4300, 4242, 200), row(4301, 4300, 300), row(9, 1, 999)];
// A machine on which exactly these processes run, each started at the given moment.
const machine = (started) => ({
  rows,
  alive: (pids) => pids.filter((pid) => pid in started),
  ticks: (pid) => started[pid] ?? null,
});

describe('job notes', () => {
  test('a note stands in for the scope of a job', () => {
    jobs.noteJob(NOTE);
    assert.equal(fs.statSync(path.join(jobs.JOBS_DIR, 'plain-4242.json')).mode & 0o777, 0o600);
    const both = machine({ 4242: 'runner-start', 4300: 'leader-start' });
    const [job] = jobs.plainJobs({ ...both, now: Date.now() + 90_000 });
    assert.deepEqual(
      { ...job, ageS: Math.round(job.ageS / 10) * 10 },
      {
        unit: 'plain-4242',
        dir: null,
        plain: true,
        label: 'tests',
        session8: 'aaaaaaaa',
        reserveMB: 800,
        runner: 4242,
        repo: 'app',
        born: 'runner-start',
        around: [],
        group: 4300,
        pids: [4300, 4301],
        ageS: 90,
        currentMB: 500,
        runnerAlive: true,
      },
    );
    assert.equal(jobs.notedSession(4242), 'aaaaaaaa');
    assert.equal(jobs.notedSession(4243), null);
    assert.deepEqual(jobs.guardJobs().length, 0);
  });

  test('a job outlives its runner while the process that led it is still the same one', () => {
    jobs.noteJob(NOTE);
    const [left] = jobs.plainJobs(machine({ 4300: 'leader-start' }));
    assert.deepEqual(
      [left.runnerAlive, left.group, left.pids, left.currentMB],
      [false, 4300, [4300, 4301], 500],
    );
    assert.deepEqual(noted(), ['plain-4242.json']);
  });

  test('a helper the runner itself has running is no part of its job', () => {
    jobs.noteJob(NOTE);
    // The runner asks `lsof` or `ps` about its job now and then: a look may catch one of them.
    const withHelper = () => [...rows(), row(4310, 4242, 40)];
    const both = machine({ 4242: 'runner-start', 4300: 'leader-start' });
    const [job] = jobs.plainJobs({ ...both, rows: withHelper });
    assert.deepEqual([job.pids, job.currentMB], [[4300, 4301], 500]);
    // Without the process that led the job, everything below the runner is taken for it.
    const [bare] = jobs.plainJobs({ ...machine({ 4242: 'runner-start' }), rows: withHelper });
    assert.deepEqual([bare.group, bare.pids], [0, [4300, 4310, 4301]]);
  });

  test('a note is cleared once neither process is the one it names', () => {
    jobs.noteJob(NOTE);
    assert.deepEqual(jobs.plainJobs(machine({ 4242: 'another', 4300: 'another' })), []);
    assert.deepEqual(noted(), []);
    jobs.noteJob({ ...NOTE, groupBorn: null });
    assert.deepEqual(jobs.plainJobs(machine({ 4300: 'leader-start' })), []);
    assert.deepEqual(noted(), []);
    assert.deepEqual(jobs.plainJobs(), []);
  });

  test('what a dead runner left is killed as a group', async () => {
    const leader = spawn('sh', ['-c', 'sleep 30 & wait'], { detached: true, stdio: 'ignore' });
    const gone = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    await exitOf(gone);
    while (!scope.descendants(leader.pid).length)
      await new Promise((resolve) => setTimeout(resolve, 50));
    const [child] = scope.descendants(leader.pid);
    jobs.noteJob({
      ...NOTE,
      unit: `plain-${gone.pid}`,
      runner: gone.pid,
      group: leader.pid,
      groupBorn: scope.startTicks(leader.pid),
    });
    const found = jobs.plainJobs();
    assert.deepEqual(
      found.map((job) => [job.runnerAlive, job.group, job.pids]),
      [[false, leader.pid, [leader.pid, child]]],
    );
    assert.deepEqual(
      jobs.stopJobs(found).map((stopped) => stopped.killed),
      [2],
    );
    await exitOf(leader);
    assert.deepEqual(scope.living([leader.pid, child]), []);
    assert.deepEqual(noted(), []);
  });

  test('the jobs started inside a job are found by its name and stopped with it', async () => {
    const leader = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    await new Promise((resolve) => leader.on('spawn', resolve));
    const inner = {
      ...{ ...NOTE, unit: 'plain-4250', runner: 4250 },
      ...{ group: leader.pid, groupBorn: scope.startTicks(leader.pid) },
    };
    jobs.noteJob({ ...inner, around: ['plain-4100', 'plain-4242'] });
    assert.deepEqual(
      jobs.partsOf('plain-4242').map((job) => [job.unit, job.around, job.group]),
      [['plain-4250', ['plain-4100', 'plain-4242'], leader.pid]],
    );
    assert.equal(jobs.partsOf('plain-4100').length, 1);
    // A job is named whole, and a note of an older ckit names no job around it.
    assert.deepEqual(jobs.partsOf('plain-42'), []);
    jobs.noteJob(inner);
    assert.deepEqual(jobs.partsOf('plain-4242'), []);
    jobs.noteJob({ ...inner, around: 'plain-4242' });
    assert.deepEqual(jobs.partsOf('plain-4242'), []);
    jobs.noteJob({ ...inner, around: ['plain-4242'] });
    assert.deepEqual(
      jobs.stopJobs(jobs.partsOf('plain-4242')).map((stopped) => stopped.killed),
      [1],
    );
    await exitOf(leader);
    assert.deepEqual(noted(), []);
  });

  test('a process that only took the pid of a job is left alone', async () => {
    const innocent = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    await new Promise((resolve) => innocent.on('spawn', resolve));
    jobs.noteJob({ ...NOTE, runner: 4242, group: innocent.pid, groupBorn: 'an earlier process' });
    jobs.stopJobs(jobs.plainJobs());
    assert.equal(scope.isAlive(innocent.pid), true);
    assert.deepEqual(noted(), []);
    innocent.kill('SIGKILL');
    await exitOf(innocent);
  });
});
