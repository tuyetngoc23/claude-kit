// Run: node --test src/cli/guard-ending.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-ending-')));
process.env.XDG_RUNTIME_DIR = path.join(base, 'run');
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
delete process.env.CLAUDE_KIT_UNIT_PREFIX;
fs.mkdirSync(process.env.XDG_RUNTIME_DIR);
const { blockedStop, ending, finish, runs, shedStop, starved } = await import('./guard-ending.mjs');
const { budget: budgetOf } = await import('../lib/grant.mjs');
const { claimShed } = await import('../lib/queue.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

// A unit no journal has heard of, so that only what the runner saw decides. Killed by SIGKILL
// at 900M with its grant at its cap, as a build is that the machine has no memory left for.
let serial = 0;
const killed = (over = {}) => ({
  job: { unit: `ckit-mg-ending-${process.pid}-${++serial}`, label: 'build', scoped: true },
  budget: { capMB: 4096 },
  startedAt: Date.now() - 5000,
  result: { status: null, signal: 'SIGKILL' },
  exitCode: 137,
  ...over,
  stats: { rawPeakMB: 900, oomKills: 0, ownOoms: 0, capHits: null, memory: null, ...over.stats },
  state: { grantMB: 4096, stalledMs: 0, ...over.state },
});

describe('how a run ended', () => {
  test('a stop by its own runner is taken as that', () => {
    const run = killed({ stats: { memory: blockedStop(1024) } });
    assert.deepEqual(ending(run), { memory: blockedStop(1024), exceeded: false });
  });

  test('a kill by the kernel below the cap is the machine running out, not the job', () => {
    const machine = ending(killed({ stats: { oomKills: 3, ownOoms: 0 } }));
    assert.equal(machine.exceeded, false);
    assert.equal(machine.memory.kind, 'shed');
    assert.match(machine.memory.text, /killed by the kernel because the machine ran out of memory/);
    const cap = ending(killed({ stats: { oomKills: 3, ownOoms: 1 } }));
    assert.deepEqual(cap, { memory: null, exceeded: true });
  });

  test('a kill at the cap is the cap, whoever saw it', () => {
    assert.deepEqual(ending(killed({ stats: { rawPeakMB: 4090 } })), {
      memory: null,
      exceeded: true,
    });
    // A kill nobody can explain stays what it is: exit code 137 and no word about memory.
    assert.deepEqual(ending(killed()), { memory: null, exceeded: false });
    const plain = killed({ stats: { rawPeakMB: 4090 } });
    plain.job.scoped = false;
    assert.deepEqual(ending(plain), { memory: null, exceeded: false });
  });

  test('a stop by another runner is read from the mark it left, once', () => {
    const run = killed();
    assert.equal(claimShed(true, { unit: run.job.unit, why: 'pressure' }), true);
    const own = path.join(process.env.XDG_RUNTIME_DIR, 'ckit-guard.shed');
    assert.equal(fs.readdirSync(own).length, 1);
    const end = ending(run);
    assert.equal(end.memory.kind, 'shed');
    assert.match(
      end.memory.text,
      /stopped to keep the machine responsive \(programs were stalling/,
    );
    assert.equal(fs.readdirSync(own).length, 0);
    // A run of the same unit that started after the stop was not the one that was stopped.
    assert.equal(ending({ ...run, startedAt: Date.now() + 1000 }).memory, null);
  });

  test('a failed test run that stalled on memory is doubted, a stopped one is not', () => {
    const tests = (result, exitCode, stalledMs) => {
      const run = killed({ result, exitCode, state: { stalledMs } });
      run.job.label = 'tests';
      return ending(run).memory;
    };
    const failed = tests({ status: 1, signal: null }, 1, 2600);
    assert.equal(failed.kind, 'stalled');
    assert.match(failed.text, /stalled on memory for 3s/);
    assert.equal(tests({ status: 1, signal: null }, 1, 500), null);
    // Stopped by a release: running it once more would undo what was asked for.
    assert.equal(tests({ status: null, signal: 'SIGTERM' }, 143, 2600), null);
    const build = killed({ result: { status: 1, signal: null }, exitCode: 1 });
    build.state.stalledMs = 2600;
    assert.equal(ending(build).memory, null);
  });
});

describe('what a stopped run says about the next one', () => {
  test('a job stopped at its grant was short of memory, whoever stopped it', () => {
    assert.equal(starved(blockedStop(1024), { atGrant: false }), true);
    assert.equal(starved(shedStop('pressure'), { atGrant: true }), true);
    // Stopped below its grant, a job only made room: it says nothing about what it needs.
    assert.equal(starved(shedStop('pressure'), { atGrant: false }), false);
    assert.equal(starved({ kind: 'stalled', text: '' }, { atGrant: true }), false);
    assert.equal(starved(null, { atGrant: true }), false);
  });
});

describe('the lines a caller reads', () => {
  const outcome = {
    exitCode: 137,
    memory: null,
    exceeded: false,
    peakMB: 900,
    grantedMB: 2048,
    heldMB: 0,
    killed: 0,
    seconds: 12,
    availableAtStart: 6000,
    availableAfter: 5000,
  };
  const printed = (t, run) => {
    const log = t.mock.method(console, 'log', () => {});
    const code = finish({ label: 'build' }, { capMB: 4096 }, run);
    return { code, lines: log.mock.calls.map((call) => call.arguments[0]) };
  };

  test('a job stopped for memory ends with 75 and says that it did not fail', (t) => {
    const { code, lines } = printed(t, { ...outcome, memory: blockedStop(2048) });
    assert.equal(code, 75);
    assert.match(
      lines[0],
      /^memory-guard: build exit 75 in 12s · peak 900M \(cap 4\.0G\) · granted 2\.0G · held at exit 0M · leftovers killed 0 · available 5\.9G → 4\.9G$/,
    );
    assert.match(
      lines[1],
      /needed more than the 2\.0G it was granted .*The job itself did not fail/,
    );
  });

  test('a job killed at its cap keeps its exit code and is told to raise the cap', (t) => {
    const { code, lines } = printed(t, { ...outcome, exceeded: true });
    assert.equal(code, 137);
    assert.match(
      lines[1],
      /the job exceeded its cap and was killed\. Rerun with --cap <MB> above 4\.0G/,
    );
  });

  test('a test run that stalled keeps its exit code and is doubted', (t) => {
    const stalled = { kind: 'stalled', text: 'failed after it had stalled on memory for 3s' };
    const { code, lines } = printed(t, { ...outcome, exitCode: 1, memory: stalled });
    assert.equal(code, 1);
    assert.match(lines[0], /^memory-guard: build exit 1 in 12s/);
    assert.match(lines[1], /Run it again before trusting a failure by timeout/);
  });

  test('a job without a cgroup has no grant to name', (t) => {
    const { lines } = printed(t, { ...outcome, exitCode: 0, grantedMB: null });
    assert.match(lines[0], /peak 900M \(cap 4\.0G\) · held at exit/);
    assert.equal(lines.length, 1);
  });
});

describe('a job that is run once more', () => {
  const ran = {
    exitCode: 0,
    memory: null,
    exceeded: false,
    peakMB: 4300,
    grantedMB: 4096,
    heldMB: 0,
    killed: 0,
    seconds: 63,
    availableAtStart: 6000,
    availableAfter: 6000,
  };
  const atCap = { ...ran, exitCode: 137, exceeded: true };
  const short = { ...ran, exitCode: 137, memory: blockedStop(3072) };
  const ONCE_MORE =
    /^memory-guard: build was stopped: it needed more than the 3\.0G it was granted and the machine had no more to give, 63s after its start\. It waits for memory and runs once more; the output above belongs to the run that stopped\.$/;
  const RAISED =
    'memory-guard: build was killed by the kernel at its cap of 4.0G, 63s after its start. The guard chose that cap. It waits for memory and runs once more, with a cap of 6.0G; the output above belongs to the run that was killed.';
  const EXCEEDED = (above) =>
    `memory-guard: the job exceeded its cap and was killed. Rerun with --cap <MB> above ${above} only if status shows room; otherwise narrow the job.`;

  // A job whose runs end as the test says, in order, under the caps the guard would choose on a
  // machine of `totalMB`. `capFrom` names who set the cap, `waits` how each wait for memory ends.
  const play = async (t, endings, given = {}) => {
    const { label = 'build', again = 1, waitMs = 600_000, totalMB = 15720 } = given;
    const { cap, capFrom = null, waits = [] } = given;
    const log = t.mock.method(console, 'log', () => {});
    const budgets = [];
    const freed = [];
    const code = await runs(
      { label },
      { again, waitMs },
      {
        budget: (killedAtMB) => ({ ...budgetOf(label, { cap, killedAtMB }, [], totalMB), capFrom }),
        wait: async () => waits.shift() ?? { ok: true, ms: 0 },
        run: async (budget) => {
          budgets.push(budget);
          return endings[budgets.length - 1];
        },
        free: async (killedAtCap) => freed.push(killedAtCap),
      },
    );
    const lines = log.mock.calls.map((call) => call.arguments[0]);
    log.mock.restore();
    return { code, lines, freed, caps: budgets.map((budget) => [budget.needMB, budget.capMB]) };
  };

  test('a build that was stopped for memory waits and runs once more', async (t) => {
    const { code, lines, freed, caps } = await play(t, [short, ran]);
    assert.equal(code, 0);
    assert.deepEqual(caps, [
      [3072, 4096],
      [3072, 4096],
    ]);
    assert.deepEqual(freed, [false]);
    assert.match(lines[0], ONCE_MORE);
    assert.match(lines[1], /^memory-guard: build exit 0 in 63s · peak 4\.2G \(cap 4\.0G\)/);
    assert.equal(lines.length, 2);
    // A job that never fits has no run to report.
    const never = await play(t, [ran], { waits: [{ ok: false, ms: 1000 }] });
    assert.deepEqual([never.code, never.caps, never.lines], [75, [], []]);
  });

  test('a build killed at a cap the guard chose runs once more with a higher cap', async (t) => {
    const { code, lines, freed, caps } = await play(t, [atCap, ran]);
    assert.equal(code, 0);
    // The run after the kill starts with as much as the old cap: the job is known to take it.
    assert.deepEqual(caps, [
      [3072, 4096],
      [4096, 6144],
    ]);
    assert.deepEqual(freed, [true]);
    assert.equal(lines[0], RAISED);
    assert.match(lines[1], /^memory-guard: build exit 0 in 63s · peak 4\.2G \(cap 6\.0G\)/);
    assert.equal(lines.length, 2);
  });

  test('a cap that somebody set is never raised', async (t) => {
    for (const capFrom of ['--cap', 'memoryGuard.budgets.verify.cap']) {
      const set = { label: 'verify-build', cap: 4500, capFrom };
      const { code, lines, caps } = await play(t, [atCap, ran], set);
      assert.equal(code, 137);
      assert.deepEqual(caps, [[3072, 4500]]);
      assert.match(
        lines[0],
        /^memory-guard: verify-build exit 137 in 63s · peak 4\.2G \(cap 4\.4G\)/,
      );
      assert.equal(
        lines[1],
        `memory-guard: the job exceeded its cap and was killed. The cap of 4.4G comes from ${capFrom}, and the guard never raises a cap that somebody set. Leave it out to let the guard choose the cap, or set it above 4.4G only if status shows room; otherwise narrow the job.`,
      );
      assert.equal(lines.length, 2);
    }
  });

  test('a kill that was not at a cap is not run again', async (t) => {
    // Without a scope nothing caps a job, so a kill says nothing about a cap.
    const { code, lines, caps } = await play(t, [{ ...ran, exitCode: 137 }, ran]);
    assert.equal(code, 137);
    assert.equal(caps.length, 1);
    assert.match(lines[0], /^memory-guard: build exit 137 /);
    assert.equal(lines.length, 1);
  });

  test('one rerun is all there is, whatever stopped the run before it', async (t) => {
    const first = await play(t, [short, atCap, ran]);
    assert.equal(first.code, 137);
    assert.equal(first.caps.length, 2);
    assert.match(first.lines[0], ONCE_MORE);
    assert.equal(first.lines.at(-1), EXCEEDED('4.2G'));
    const second = await play(t, [atCap, short, ran]);
    assert.equal(second.code, 75);
    assert.equal(second.caps.length, 2);
    assert.equal(second.lines[0], RAISED);
    assert.match(second.lines.at(-1), /The job itself did not fail/);
    // With none, the kill is the end, as it is for a job that is not one to run again.
    const none = await play(t, [atCap, ran], { again: 0 });
    assert.deepEqual([none.code, none.caps.length, none.lines.at(-1)], [137, 1, EXCEEDED('4.2G')]);
  });

  test('a cap is raised once in a call, however many reruns are left', async (t) => {
    const twice = await play(t, [atCap, atCap, ran], { again: 3 });
    assert.equal(twice.code, 137);
    assert.deepEqual(twice.caps, [
      [3072, 4096],
      [4096, 6144],
    ]);
    assert.equal(twice.lines.at(-1), EXCEEDED('6.0G'));
    // A later run does not fall back to the cap the job was killed at.
    const kept = await play(t, [atCap, short, ran], { again: 3 });
    assert.equal(kept.code, 0);
    assert.deepEqual(
      kept.caps.map(([, capMB]) => capMB),
      [4096, 6144, 6144],
    );
    assert.deepEqual(kept.freed, [true, false]);
  });

  test('a raised run that cannot start leaves the killed run as the result', async (t) => {
    const waits = [
      { ok: true, ms: 0 },
      { ok: false, ms: 60_000 },
    ];
    const { code, lines, caps } = await play(t, [atCap, ran], { waits });
    assert.equal(code, 137);
    assert.equal(caps.length, 1);
    assert.equal(lines[0], RAISED);
    assert.match(lines[1], /^memory-guard: build exit 137 in 63s · peak 4\.2G \(cap 4\.0G\)/);
    assert.equal(lines[2], EXCEEDED('4.2G'));
    assert.equal(lines.length, 3);
  });

  test('a machine with no room above the cap runs the job once', async (t) => {
    // 6144 MB of RAM less the floor is the cap itself; 6500 MB leaves less than a step above it.
    for (const totalMB of [6144, 6500]) {
      const { code, lines, caps } = await play(t, [atCap, ran], { totalMB });
      assert.equal(code, 137);
      assert.deepEqual(caps, [[3072, 4096]]);
      assert.equal(lines.at(-1), EXCEEDED('4.2G'));
      assert.equal(lines.length, 2);
    }
  });

  test('a job that has used up its --wait is not run again', async (t) => {
    const waits = () => [{ ok: true, ms: 600_000 }];
    const killed = await play(t, [atCap, ran], { waits: waits() });
    assert.deepEqual([killed.code, killed.caps.length], [137, 1]);
    assert.equal(killed.lines.at(-1), EXCEEDED('4.2G'));
    const stopped = await play(t, [short, ran], { waits: waits() });
    assert.deepEqual([stopped.code, stopped.caps.length], [75, 1]);
  });
});
