// Run: node --test src/lib/governor.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FAST_MS, governor, SLOW_MS } from './governor.mjs';

// A job and a machine whose readings a test changes between ticks; `log` keeps what was done.
function setup({ label = 'build', capMB = 4096, grantMB = 1024, enforced = true, ...over } = {}) {
  const clock = { at: 0 };
  const log = [];
  const job = { usedMB: 500, currentMB: null, stallUs: 0, ...over.job };
  const machine = {
    availableMB: 6000,
    swapFreeMB: 0,
    swapTotalMB: 1955,
    fullUs: 0,
    ...over.machine,
  };
  const world = { free: 5000, lockFree: true, setOk: true, claim: true, jobs: [], gone: false };
  const gov = governor({
    unit: 'mine',
    label,
    capMB,
    grantMB,
    floorMB: 2048,
    enforced,
    now: () => clock.at,
    read: {
      job: () => {
        log.push('read job');
        // Without page cache a job holds what it uses.
        return world.gone ? null : { ...job, currentMB: job.currentMB ?? job.usedMB };
      },
      machine: () => ({ ...machine }),
      jobs: () => world.jobs,
      free: () => world.free,
    },
    act: {
      assert: () => {},
      setGrant: (mb) => (log.push(`grant ${mb}`), world.setOk),
      lock: () => (log.push('lock'), world.lockFree),
      unlock: () => log.push('unlock'),
      claimShed: (victim, why) => (log.push(`claim ${victim.unit} ${why}`), world.claim),
      kill: (victim) => log.push(`kill ${victim.unit}`),
    },
  });
  const step = (ms, change = {}) => {
    clock.at += ms;
    Object.assign(job, change.job);
    Object.assign(machine, change.machine);
    return gov.tick();
  };
  // The job waits for memory for the whole step, or for a share of it.
  const hold = (ms, share = 1) => step(ms, { job: { stallUs: job.stallUs + ms * 1000 * share } });
  const did = (prefix) => log.filter((line) => line.startsWith(prefix));
  return { gov, job, machine, world, log, step, hold, did };
}

const types = (result) => result.events.map((event) => event.type);

describe('governor: the grant', () => {
  test('extends under the start lock when the job nears its grant and memory is free', () => {
    const { gov, step, log } = setup();
    assert.deepEqual(types(step(0)), []);
    const result = step(250, { job: { usedMB: 950 } });
    assert.deepEqual(result.events, [{ type: 'extended', grantMB: 1536 }]);
    assert.deepEqual(log.slice(-3), ['lock', 'grant 1536', 'unlock']);
    assert.equal(gov.state().grantMB, 1536);
    assert.equal(gov.state().highestMB, 1536);
  });

  test('says whether the job was at its grant when it was last looked at', () => {
    const { gov, step, world } = setup();
    step(0);
    assert.equal(gov.state().atGrant, false);
    world.free = 0;
    step(250, { job: { usedMB: 700, currentMB: 1010 } });
    assert.equal(gov.state().atGrant, true);
    step(250, { job: { currentMB: 800 } });
    assert.equal(gov.state().atGrant, false);
  });

  test('tries again on the next tick while another guard holds the lock', () => {
    const { step, world } = setup({ job: { usedMB: 950 } });
    world.lockFree = false;
    assert.deepEqual(types(step(0)), []);
    world.lockFree = true;
    assert.deepEqual(types(step(250)), ['extended']);
  });

  test('is refused when nothing is free and asks again a second later', () => {
    const { step, world, did, gov } = setup({ job: { usedMB: 950 } });
    world.free = 50;
    assert.deepEqual(types(step(0)), []);
    assert.deepEqual(types(step(250)), []);
    assert.equal(did('lock').length, 1);
    assert.deepEqual(types(step(750)), []);
    assert.equal(did('lock').length, 2);
    world.free = 300;
    assert.deepEqual(step(1000).events, [{ type: 'extended', grantMB: 1324 }]);
    assert.equal(gov.state().grantMB, 1324);
  });

  test('never passes the cap', () => {
    const { step, did } = setup({ grantMB: 4000, job: { usedMB: 3900 } });
    assert.deepEqual(step(0).events, [{ type: 'extended', grantMB: 4096 }]);
    assert.deepEqual(types(step(250, { job: { usedMB: 4090 } })), []);
    assert.equal(did('lock').length, 1);
  });

  test('a limit that could not be set leaves the grant as it was', () => {
    const { step, world, gov } = setup({ job: { usedMB: 950 } });
    world.setOk = false;
    assert.deepEqual(types(step(0)), []);
    assert.equal(gov.state().grantMB, 1024);
  });

  test('a job that stalls with its page cache at the grant is extended, though it uses less', () => {
    const { step, hold } = setup({ job: { usedMB: 600, currentMB: 1024 } });
    step(0);
    assert.deepEqual(types(hold(250)), ['extended']);
  });

  test('stalling below the grant does not ask for more', () => {
    const { step, hold, did } = setup({ job: { usedMB: 600 } });
    step(0);
    for (let i = 0; i < 40; i++) hold(250);
    assert.equal(did('lock').length, 0);
  });
});

describe('governor: a job that cannot get more', () => {
  test('is given up on after a few seconds at its grant, a test sooner than a build', () => {
    const seconds = (label) => {
      const { step, hold, world, gov } = setup({ label, job: { usedMB: 1010 } });
      world.free = 0;
      step(0);
      for (let i = 1; i <= 60; i++) {
        const result = hold(250);
        if (result.events.length) {
          assert.deepEqual(result.events, [{ type: 'blocked', grantMB: 1024, usedMB: 1010 }]);
          assert.ok(gov.state().stalledMs >= i * 250);
          return (i * 250) / 1000;
        }
      }
      return null;
    };
    assert.equal(seconds('tests'), 3.25);
    assert.equal(seconds('build'), 8.25);
  });

  test('says so once and leaves the job alone afterwards', () => {
    const { step, hold, world, log } = setup({ label: 'tests', job: { usedMB: 1010 } });
    world.free = 0;
    step(0);
    const all = [];
    for (let i = 0; i < 30; i++) all.push(...types(hold(250)));
    assert.deepEqual(all, ['blocked']);
    const reads = log.filter((line) => line === 'read job').length;
    hold(250);
    assert.equal(log.filter((line) => line === 'read job').length, reads);
  });

  test('a tick with little waiting does not start the count again', () => {
    const { step, hold, world } = setup({ label: 'tests', job: { usedMB: 1010 } });
    world.free = 0;
    step(0);
    const shares = [1, 1, 1, 0.3, 1, 0.05, 1, 1, 0.2, 1, 1, 1, 1];
    const seen = shares.map((share) => types(hold(250, share)).join());
    assert.equal(seen.indexOf('blocked'), 12);
  });

  test('a job that waits a little at its grant is given more while the machine has room', () => {
    const { step, hold } = setup({ label: 'build', job: { usedMB: 600, currentMB: 1024 } });
    step(0);
    assert.deepEqual(types(hold(250, 0.2)), ['extended']);
    // Never refused, it is not stopped however long it goes on waiting a little.
    const seen = Array.from({ length: 60 }, () => types(hold(250, 0.2)).join());
    assert.ok(!seen.includes('blocked'), seen.join(' '));
  });

  test('a job that waits only now and then is stopped once it has waited long enough', () => {
    const { step, hold, world } = setup({ label: 'tests', job: { usedMB: 1010 } });
    world.free = 0;
    step(0);
    let ticks = 0;
    while (ticks < 60 && !types(hold(250, 0.15)).length) ticks++;
    // A quarter of the three seconds a test is given, at 15% of each tick.
    assert.equal(ticks, 19);
  });

  test('a job that stops pressing against its grant is counted from the start again', () => {
    const { step, hold, world } = setup({ label: 'tests', job: { usedMB: 1010 } });
    world.free = 0;
    step(0);
    for (let i = 0; i < 8; i++) assert.deepEqual(types(hold(250)), []);
    for (let i = 0; i < 10; i++) assert.deepEqual(types(step(250)), []);
    for (let i = 0; i < 12; i++) assert.deepEqual(types(hold(250)), []);
    assert.deepEqual(types(hold(250)), ['blocked']);
  });

  test('carries on when memory comes back before the limit', () => {
    const { step, hold, world } = setup({ label: 'tests', job: { usedMB: 1010 } });
    world.free = 0;
    step(0);
    for (let i = 0; i < 8; i++) assert.deepEqual(types(hold(250)), []);
    world.free = 2000;
    assert.deepEqual(types(hold(250)), ['extended']);
    world.free = 0;
    for (let i = 0; i < 8; i++) assert.deepEqual(types(step(250)), []);
  });
});

describe('governor: trimming', () => {
  test('trims a dev server that holds much more than it uses, after two minutes', () => {
    const { step, gov } = setup({
      label: 'serve',
      grantMB: 4200,
      capMB: 4200,
      job: { usedMB: 2030 },
    });
    step(0);
    assert.deepEqual(types(step(119_000)), []);
    assert.deepEqual(step(1000).events, [{ type: 'trimmed', grantMB: 2542 }]);
    assert.equal(gov.state().grantMB, 2542);
    assert.equal(gov.state().highestMB, 4200);
    assert.deepEqual(types(step(200_000)), []);
  });

  test('starts counting again when the server needs its grant in between', () => {
    const { step } = setup({ label: 'serve', grantMB: 4200, capMB: 4200, job: { usedMB: 2030 } });
    step(0);
    step(100_000, { job: { usedMB: 3900 } });
    assert.deepEqual(types(step(30_000, { job: { usedMB: 2030 } })), []);
    assert.deepEqual(types(step(119_000)), []);
    assert.deepEqual(types(step(1000)), ['trimmed']);
  });

  test('a dev server may take a step out of the floor, a build may not', () => {
    const grown = (label) => {
      const { step, world } = setup({ label, grantMB: 2542, capMB: 4200, job: { usedMB: 2400 } });
      world.free = -200;
      return types(step(0));
    };
    assert.deepEqual(grown('serve'), ['extended']);
    assert.deepEqual(grown('build'), []);
  });

  test('never trims a job that ends by itself', () => {
    const { step } = setup({ label: 'build', grantMB: 4096, job: { usedMB: 500 } });
    step(0);
    assert.deepEqual(types(step(300_000)), []);
  });
});

describe('governor: a machine that runs short', () => {
  const others = [
    { unit: 'serve', label: 'serve', grantMB: 2600, capMB: 4200, usedMB: 2030, bornMs: 1 },
    { unit: 'mine', label: 'build', grantMB: 4096, capMB: 4500, usedMB: 3000, bornMs: 2 },
    { unit: 'theirs', label: 'tests', grantMB: 2560, capMB: 3584, usedMB: 900, bornMs: 3 },
  ];
  const low = { machine: { availableMB: 560 } };

  test('stops the job the rules name once the machine has been short for two seconds', () => {
    const { step, world, log } = setup({ grantMB: 4096, job: { usedMB: 3000 } });
    world.jobs = others;
    step(0, low);
    for (let i = 0; i < 7; i++) assert.deepEqual(types(step(250)), []);
    assert.deepEqual(step(250).events, [
      { type: 'shed', unit: 'theirs', own: false, why: 'memory' },
    ]);
    assert.deepEqual(log.slice(-2), ['claim theirs memory', 'kill theirs']);
  });

  test('stops nothing while another runner has just stopped a job', () => {
    const { step, world, did } = setup({ grantMB: 4096, job: { usedMB: 3000 } });
    world.jobs = others;
    world.claim = false;
    step(0, low);
    for (let i = 0; i < 12; i++) assert.deepEqual(types(step(250)), []);
    assert.ok(did('claim').length > 0);
    assert.equal(did('kill').length, 0);
  });

  test('names its own job when that is the one to stop', () => {
    const { step, world } = setup({ grantMB: 4096, job: { usedMB: 3000 } });
    world.jobs = others.slice(0, 2);
    step(0, low);
    let events = [];
    for (let i = 0; i < 8 && !events.length; i++) events = step(250).events;
    assert.deepEqual(events, [{ type: 'shed', unit: 'mine', own: true, why: 'memory' }]);
  });

  test('without a cgroup it watches only the machine and stops no job but its own', () => {
    const { step, world, did, log } = setup({ enforced: false });
    world.jobs = others;
    step(0, low);
    for (let i = 0; i < 12; i++) assert.deepEqual(types(step(250)), []);
    assert.equal(did('claim').length, 0);
    assert.equal(log.includes('read job'), false);
    world.jobs = others.slice(0, 2);
    assert.deepEqual(types(step(250)), ['shed']);
    assert.equal(did('kill').join(), 'kill mine');
  });

  test('without a cgroup it goes by the verdict of a system that gives one', () => {
    const verdict = (level) => ({ machine: { availableMB: null, swapFreeMB: null, level } });
    const { step, world, did } = setup({ enforced: false });
    world.jobs = others.slice(0, 2);
    step(0, verdict('warning'));
    for (let i = 0; i < 5; i++) assert.deepEqual(types(step(1000)), []);
    for (let i = 0; i < 3; i++) assert.deepEqual(types(step(1000, verdict('critical'))), []);
    assert.deepEqual(step(1000).events, [
      { type: 'shed', unit: 'mine', own: true, why: 'critical' },
    ]);
    assert.equal(did('kill').join(), 'kill mine');
  });
});

describe('governor: pace and measurements', () => {
  test('looks often while the job is young, near its grant or the machine is below its floor', () => {
    const { step } = setup({ grantMB: 2048, job: { usedMB: 500 } });
    assert.equal(step(0).delayMs, FAST_MS);
    assert.equal(step(20_000).delayMs, SLOW_MS);
    assert.equal(step(1000, { job: { usedMB: 1500 } }).delayMs, FAST_MS);
    assert.equal(step(1000, { job: { usedMB: 500 } }).delayMs, SLOW_MS);
    assert.equal(
      step(1000, { machine: { availableMB: 1500, swapFreeMB: 9000, swapTotalMB: 17900 } }).delayMs,
      FAST_MS,
    );
  });

  test('keeps the highest use and the latest', () => {
    const { step, gov } = setup({ label: 'serve', grantMB: 4096 });
    step(0, { job: { usedMB: 700 } });
    step(30_000, { job: { usedMB: 1900 } });
    step(30_000, { job: { usedMB: 1200 } });
    assert.equal(gov.state().peakMB, 1900);
    assert.equal(gov.state().usedMB, 1200);
  });

  test('a job whose cgroup is gone is no longer asked for more', () => {
    const { step, world, did } = setup({ job: { usedMB: 950 } });
    world.gone = true;
    assert.deepEqual(types(step(0)), []);
    assert.equal(did('lock').length, 0);
  });
});
