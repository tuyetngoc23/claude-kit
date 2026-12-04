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
const { blockedStop, ending, finish, shedStop, starved } = await import('./guard-ending.mjs');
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
