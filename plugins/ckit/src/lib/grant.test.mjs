// Run: node --test src/lib/grant.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  admission,
  blockedLimitMs,
  blockedSample,
  budget,
  commandKey,
  enclosing,
  family,
  freeForJobs,
  givesBack,
  headroom,
  isBatch,
  killedAt,
  labelOf,
  machineCritical,
  needFor,
  nextGrant,
  raisedCap,
  roomToGrow,
  roomy,
  shedVictim,
  swapCredit,
  trimTarget,
  usedMB,
  wantsMore,
  yieldsTo,
} from './grant.mjs';

const MB = 1048576;

describe('what a job is granted at its start', () => {
  test('need is the highest measured run plus a margin, else the default of the label', () => {
    const base = { baseMB: 3072, capMB: 8192 };
    assert.equal(needFor({ ...base }), 3072);
    assert.equal(needFor({ ...base, samples: [124, 3600, 157, 130, 3500] }), 4268);
    assert.equal(needFor({ ...base, samples: [124] }), 271);
    assert.equal(needFor({ ...base, samples: [3600], capMB: 4096 }), 4096);
  });

  test('a reserve raises the need but cannot push it below half of what was measured', () => {
    const base = { baseMB: 2560, capMB: 8192 };
    assert.equal(needFor({ ...base, reserveMB: 400 }), 400);
    assert.equal(needFor({ ...base, reserveMB: 400, samples: [1100] }), 697);
    assert.equal(needFor({ ...base, reserveMB: 3000, samples: [1100] }), 3000);
    assert.equal(needFor({ ...base, reserveMB: 1 }), 128);
  });

  test('with reserve "base" a label that ran light never asks for less than its default', () => {
    const base = { baseMB: 2560, capMB: 8192, samples: [300] };
    assert.equal(needFor(base), 473);
    assert.equal(needFor({ ...base, mode: 'base' }), 2560);
  });

  test('before its first measurement a label that stayed small under the old version asks for less', () => {
    const base = { baseMB: 2560, capMB: 8192 };
    assert.equal(needFor({ ...base, hintMB: 1050 }), 1336);
    // The old peaks counted page cache: a high one is no reason to ask for more than the default.
    assert.equal(needFor({ ...base, hintMB: 4500 }), 2560);
    // A measurement of the command itself, a reserve and the "base" setting all come first.
    assert.equal(needFor({ ...base, hintMB: 1050, samples: [1100] }), 1393);
    assert.equal(needFor({ ...base, hintMB: 1050, reserveMB: 1500 }), 1500);
    assert.equal(needFor({ ...base, hintMB: 1050, mode: 'base' }), 2560);
    assert.deepEqual(budget('typecheck', { legacyPeakMB: 171 }), {
      label: 'typecheck',
      capMB: 2560,
      needMB: 325,
    });
  });

  test('the cap follows what a job really held and stays below the machine', () => {
    assert.deepEqual(budget('build'), { label: 'build', capMB: 4096, needMB: 3072 });
    // One step above the grant: a run that goes a little higher than the measured ones is not
    // killed at its cap, and the grant is not squeezed against it.
    assert.equal(budget('build', {}, [3900]).capMB, 5125);
    assert.deepEqual(budget('build', {}, [4997]), { label: 'build', capMB: 6387, needMB: 5875 });
    assert.deepEqual(budget('tests', {}, [894]), { label: 'tests', capMB: 3584, needMB: 1157 });
    assert.equal(budget('build', { cap: 4500 }, [3900]).capMB, 4500);
    // What an older version measured keeps the cap where it was and never raises what is asked.
    assert.deepEqual(budget('build', { legacyPeakMB: 4500 }), {
      label: 'build',
      capMB: 5012,
      needMB: 3072,
    });
    assert.equal(budget('build', { cap: 99999999 }, [], 15720).capMB, 13672);
    assert.equal(budget('build', { cap: 99999999, floorMB: 0 }, [], 15720).capMB, 15720);
    assert.equal(budget('unheard-of').needMB, 1024);
  });

  test('after a kill at a cap the guard chose, the next cap is half as high again', () => {
    assert.equal(raisedCap(4096), 6144);
    // The job is known to take as much as the old cap, so its next run starts with that much.
    assert.deepEqual(budget('build', { killedAtMB: 4096 }), {
      label: 'build',
      capMB: 6144,
      needMB: 4096,
    });
    assert.deepEqual(budget('build', { killedAtMB: 6387 }, [4997]), {
      label: 'build',
      capMB: 9581,
      needMB: 6387,
    });
    // A cap that somebody set stays where it is, and so does one the machine has no room above.
    assert.equal(budget('build', { cap: 4500, killedAtMB: 4096 }).capMB, 4500);
    assert.equal(budget('build', { killedAtMB: 4096 }, [], 6144).capMB, 4096);
    assert.equal(budget('build', { killedAtMB: 4096 }, [], 15720).capMB, 6144);
  });

  test('a job is known by its program and what it is asked to do', () => {
    assert.equal(
      commandKey(['bash', '-c', 'cd app && CIRCLE_NODE_TOTAL=3 yarn build']),
      'yarn build',
    );
    assert.equal(commandKey(['/bin/zsh', '-c', 'yarn build && yarn export']), 'yarn build');
    assert.equal(commandKey(['sh', '-c', 'yarn build; yarn export']), 'yarn build');
    // What a script exports first is not the job: the steps of one script differ after it.
    const exported = `export PATH='/opt/node/bin':"$PATH" COREPACK_ENABLE_DOWNLOAD_PROMPT=0;`;
    assert.equal(
      commandKey(['sh', '-c', `${exported} corepack yarn@1.22.22 typecheck`]),
      'corepack yarn@1.22.22 typecheck',
    );
    assert.equal(
      commandKey(['sh', '-c', `${exported} CIRCLE_NODE_TOTAL=3 corepack yarn@1.22.22 build`]),
      'corepack yarn@1.22.22 build',
    );
    assert.equal(commandKey(['sh', '-c', 'export NODE_ENV && ng test']), 'ng test');
    assert.equal(commandKey(['sh', '-c', 'export A=1']), '?');
    assert.equal(
      commandKey([
        '/usr/bin/node',
        '/repo/node_modules/@angular/cli/bin/ng.js',
        'build',
        '--output-path=/tmp/x',
      ]),
      'node ng build',
    );
    assert.equal(
      commandKey(['pnpm', 'exec', 'ngc', '-p', 'tsconfig.app.json', '--noEmit']),
      'pnpm exec ngc',
    );
    assert.equal(commandKey(['npx', 'vitest', 'run', 'src/a.test.ts']), 'npx vitest run');
    assert.equal(commandKey(['true']), 'true');
    assert.equal(commandKey([]), '?');
  });

  test('a scope name ends in its label', () => {
    assert.equal(labelOf('c243f7c4-chrome'), 'chrome');
    assert.equal(labelOf('shared-s-serve'), 'serve');
    assert.equal(labelOf('abcd1234-verify-build'), 'verify-build');
    assert.equal(labelOf('abcd1234-custom'), 'custom');
  });
});

describe('what is free for jobs', () => {
  test('used memory leaves out the page cache and the reclaimable kernel caches', () => {
    const stat = [
      `anon ${2135 * MB}`,
      `file ${240 * MB}`,
      `shmem ${5 * MB}`,
      `inactive_file ${150 * MB}`,
      `active_file ${80 * MB}`,
      `slab_reclaimable ${20 * MB}`,
    ].join('\n');
    assert.equal(usedMB(2405 * MB, stat), 2155);
    assert.equal(usedMB(10 * MB, `inactive_file ${50 * MB}`), 0);
  });

  test('a job holds back its grant minus what it uses, however long it has run', () => {
    assert.equal(headroom({ label: 'build', grantMB: 4096, usedMB: 3000 }), 1096);
    const server = { label: 'serve', grantMB: 4200, usedMB: 2030, ageS: 4000 };
    assert.equal(headroom({ ...server, managed: true }), 2170);
    assert.equal(headroom({ label: 'build', grantMB: 1024, usedMB: 2000 }), 0);
    assert.equal(headroom({ label: 'tests', reserveMB: 1500, currentMB: 500, plain: true }), 1000);
  });

  test('without a cgroup a long-running job stops holding back after its warm-up', () => {
    const job = { label: 'serve', reserveMB: 2048, currentMB: 600, plain: true };
    assert.equal(headroom({ ...job, ageS: 200 }), 1448);
    assert.equal(headroom({ ...job, ageS: 400 }), 0);
  });

  test('a long-running job of an older ckit counts for one step of growth after its warm-up', () => {
    const server = { label: 'serve', grantMB: 4200, capMB: 4200, usedMB: 1772, managed: false };
    assert.equal(headroom({ ...server, ageS: 200 }), 2428);
    assert.equal(headroom({ ...server, ageS: 400 }), 512);
    assert.equal(headroom({ ...server, usedMB: 3000, ageS: 400 }), 750);
    assert.equal(headroom({ ...server, usedMB: 4000, ageS: 400 }), 200);
    assert.equal(headroom({ ...server, label: 'build', ageS: 400 }), 2428);
  });

  test('free for jobs counts the floor, the swap credit and every headroom', () => {
    const running = [
      { label: 'build', grantMB: 4500, usedMB: 3000 },
      { label: 'chrome', grantMB: 1100, usedMB: 673 },
      { label: 'serve', grantMB: 2900, usedMB: 2000 },
    ];
    assert.equal(freeForJobs({ availableMB: 565, running }), -4310);
    assert.equal(freeForJobs({ availableMB: 6500, creditMB: 1900, running: [] }), 6352);
    assert.equal(freeForJobs({ availableMB: null }), null);
  });

  test('swap credit is half the free swap, at most an eighth of the RAM', () => {
    const machine = { swapTotalMB: 17900, totalMB: 15720 };
    assert.equal(swapCredit({ ...machine, swapFreeMB: 14000 }), 1965);
    assert.equal(swapCredit({ ...machine, swapFreeMB: 3000 }), 1500);
    assert.equal(swapCredit({ ...machine, swapFreeMB: 14000, setting: 4000 }), 4000);
    assert.equal(swapCredit({ ...machine, swapFreeMB: 14000, setting: 0 }), 0);
  });

  test('there is no swap credit while swap is short, absent or the machine stalls', () => {
    assert.equal(swapCredit({ swapTotalMB: 1955, swapFreeMB: 100, totalMB: 15720 }), 0);
    assert.equal(swapCredit({ swapTotalMB: 17900, swapFreeMB: 1000, totalMB: 15720 }), 0);
    assert.equal(swapCredit({ swapTotalMB: 0, swapFreeMB: 0, totalMB: 15720 }), 0);
    assert.equal(swapCredit({ swapTotalMB: null, swapFreeMB: null, totalMB: 15720 }), 0);
    assert.equal(
      swapCredit({ swapTotalMB: 17900, swapFreeMB: 14000, totalMB: 15720, some10: 12 }),
      0,
    );
  });
});

describe('admission', () => {
  test('a job starts when its need fits into what is free for jobs', () => {
    const verdict = admission({ availableMB: 6000, needMB: 3000 });
    assert.deepEqual(verdict, {
      ok: true,
      kind: '',
      hopeless: false,
      freeForJobsMB: 3952,
      reason: '',
    });
    assert.equal(admission({ availableMB: 6000, needMB: 4000 }).ok, false);
    assert.equal(admission({ availableMB: 6000, needMB: 4000, creditMB: 100 }).ok, true);
    assert.equal(admission({ availableMB: null, needMB: 4000 }).ok, true);
  });

  test('says when waiting cannot help', () => {
    const batch = [{ label: 'build', grantMB: 4096, usedMB: 3000 }];
    const waits = admission({ availableMB: 3000, needMB: 3000, running: batch });
    assert.equal(waits.ok, false);
    assert.equal(waits.hopeless, false);
    assert.match(waits.reason, /^needs 2\.9G, free for jobs -144M$/);
    const old = [{ label: 'serve', grantMB: 4200, usedMB: 2030 }];
    assert.equal(admission({ availableMB: 3000, needMB: 2900, running: old }).hopeless, true);
    const mine = [{ label: 'serve', grantMB: 2600, usedMB: 2030, managed: true }];
    assert.equal(admission({ availableMB: 3000, needMB: 2900, running: mine }).hopeless, false);
    assert.equal(admission({ availableMB: 3000, needMB: 99999 }).hopeless, true);
  });

  test('jobs that have waited longer are served first', () => {
    const verdict = admission({ availableMB: 6000, needMB: 1000, aheadMB: 3500 });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.hopeless, false);
    assert.match(verdict.reason, /of which 3\.4G is kept for jobs that have waited longer/);
    assert.equal(admission({ availableMB: 6000, needMB: 400, aheadMB: 3500 }).ok, true);
  });

  test('memory pressure holds every job back', () => {
    const verdict = admission({ availableMB: 9000, needMB: 100, full10: 12 });
    assert.equal(verdict.kind, 'pressure');
    assert.equal(verdict.reason, 'memory pressure (full avg10 12%)');
    assert.equal(givesBack([]), 0);
  });

  test('where the system gives its own verdict, no job starts while that is critical', () => {
    const verdict = admission({ availableMB: 9000, needMB: 100, level: 'critical' });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.kind, 'pressure');
    assert.equal(verdict.hopeless, false);
    assert.equal(verdict.reason, 'memory pressure (the system reports it as critical)');
    assert.equal(admission({ availableMB: 9000, needMB: 100, level: 'warning' }).ok, true);
    assert.equal(admission({ availableMB: null, needMB: 100, level: 'normal' }).ok, true);
  });

  // A Mac with 7 GB: about 3 G can be handed out, and 1 G of that is left above the floor.
  const small = { availableMB: 3072, needMB: 1536 };

  test('where the system calls its memory normal, a job that is alone starts above what is free', () => {
    assert.deepEqual(admission({ ...small, level: 'normal' }), {
      ok: true,
      kind: 'alone',
      hopeless: false,
      freeForJobsMB: 1024,
      reason: '',
    });
    // Jobs that stay up do not count: with them counted, no test would run beside a dev server.
    const up = [{ label: 'serve', plain: true, reserveMB: 2048, currentMB: 900, ageS: 900 }];
    assert.equal(admission({ ...small, level: 'normal', running: up }).kind, 'alone');
    // What fits by the numbers needs no verdict.
    assert.equal(admission({ availableMB: 9000, needMB: 1536, level: 'normal' }).kind, '');
  });

  test('there a job that is not alone waits for its turn, and is not given up on', () => {
    const tests = [
      { label: 'tests', unit: 'u-tests', plain: true, reserveMB: 2560, currentMB: 400, ageS: 20 },
    ];
    const beside = admission({ ...small, level: 'normal', running: tests });
    assert.deepEqual([beside.ok, beside.kind, beside.hopeless], [false, 'turn', false]);
    assert.equal(beside.reason, 'needs 1.5G, free for jobs -1.1G; waits for its turn');
    const behind = admission({ ...small, level: 'normal', aheadMB: 1536 });
    assert.deepEqual([behind.ok, behind.kind, behind.hopeless], [false, 'turn', false]);
    assert.match(
      behind.reason,
      /of which 1\.5G is kept for jobs that have waited longer; waits for its turn$/,
    );
    // An unused dev server stops for a job that waits for memory, not for one that waits its turn.
    const waiter = { label: 'tests', hopeless: false, since: 0 };
    assert.equal(yieldsTo({ idleSeconds: 70, waiters: [waiter], now: 20_000 }), waiter);
    assert.equal(
      yieldsTo({ idleSeconds: 70, waiters: [{ ...waiter, turn: true }], now: 20_000 }),
      null,
    );
  });

  test('there a job that the numbers will serve waits for memory, as anywhere', () => {
    const busy = { label: 'tests', plain: true, reserveMB: 2560, currentMB: 2400, ageS: 20 };
    const server = { label: 'serve', plain: true, managed: true, reserveMB: 2048, currentMB: 1800 };
    const roomy = { availableMB: 4500, needMB: 3072, running: [busy, { ...server, ageS: 900 }] };
    const waits = admission({ ...roomy, level: 'normal' });
    // An unused server still makes way for it: with that memory it runs beside the tests.
    assert.deepEqual(waits, admission(roomy));
    assert.deepEqual(
      [waits.kind, waits.hopeless, waits.reason],
      ['memory', false, 'needs 3.0G, free for jobs 2.0G'],
    );
  });

  test('a warning, or a system without a verdict, leaves the numbers to decide', () => {
    const warned = admission({ ...small, level: 'warning' });
    assert.deepEqual([warned.ok, warned.kind, warned.hopeless], [false, 'memory', true]);
    assert.equal(
      warned.reason,
      'needs 1.5G, free for jobs 1.0G (the system reports memory pressure: warning)',
    );
    const silent = admission(small);
    assert.deepEqual(
      [silent.ok, silent.hopeless, silent.reason],
      [false, true, 'needs 1.5G, free for jobs 1.0G'],
    );
    assert.equal(admission({ ...small, level: 'critical' }).kind, 'pressure');
  });
});

describe('a job started inside another job', () => {
  const tests = {
    ...{ label: 'tests', unit: 'u-tests', plain: true },
    ...{ reserveMB: 2560, currentMB: 106, ageS: 20 },
  };
  const other = {
    ...{ label: 'build', unit: 'u-other', plain: true },
    ...{ reserveMB: 3072, currentMB: 1000, ageS: 30 },
  };
  // 2652 MB are above the floor, and the tests hold back 2454 of them that they do not use.
  const tight = { availableMB: 4700, needMB: 1536, running: [tests] };

  test('the jobs around a process are read from its environment', () => {
    assert.deepEqual(enclosing({}), []);
    assert.deepEqual(enclosing({ CLAUDE_KIT_GUARD_UNIT: 'b' }), ['b']);
    const line = { CLAUDE_KIT_GUARD_UNIT: 'b', CLAUDE_KIT_GUARD_CHAIN: 'a,b' };
    assert.deepEqual(enclosing(line), ['a', 'b']);
    // A line that does not end in the job itself was left by a job that is not around it.
    assert.deepEqual(enclosing({ ...line, CLAUDE_KIT_GUARD_UNIT: 'c' }), ['c']);
    // Whoever takes the first variable away says that the process is in no job.
    assert.deepEqual(enclosing({ CLAUDE_KIT_GUARD_CHAIN: 'a,b' }), []);
  });

  test('of the jobs around it only those that still run count, the nearest last', () => {
    const running = [{ unit: 'b' }, { unit: 'x' }, { unit: 'a' }];
    assert.deepEqual(family(running, ['a', 'b', 'gone']), {
      inside: [{ unit: 'a' }, { unit: 'b' }],
      hosting: [],
      others: [{ unit: 'x' }],
    });
    assert.equal(family(running, ['gone']).others, running);
    assert.equal(family(running).others, running);
    // systemd lists a running job by its scope; the job was told that name without the ending.
    const scoped = [{ unit: 'ckit-mg-a-tests-1.scope' }, { label: 'serve' }];
    assert.deepEqual(family(scoped, ['ckit-mg-a-tests-1']).inside, [scoped[0]]);
    assert.deepEqual(family(scoped, [null, '']).inside, []);
  });

  test('counted like any other job it would wait for the job that waits for it', () => {
    const apart = admission(tight);
    assert.deepEqual(
      [apart.ok, apart.kind, apart.hopeless, apart.reason],
      [false, 'memory', false, 'needs 1.5G, free for jobs 198M'],
    );
  });

  test('the room kept for the job it runs in is not held against it', () => {
    assert.deepEqual(admission({ ...tight, around: ['u-tests'] }), {
      ok: true,
      kind: 'inside',
      hopeless: false,
      freeForJobsMB: 2652,
      reason: '',
    });
    // A runner of an older ckit names the one job around it.
    assert.equal(admission({ ...tight, around: 'u-tests' }).kind, 'inside');
    // With room for both by the numbers there is nothing to say at the start.
    assert.equal(admission({ ...tight, availableMB: 9000, around: ['u-tests'] }).kind, '');
    // A job that has ended is around nothing, also when its name is still in the environment.
    assert.deepEqual(admission({ ...tight, around: ['gone'] }), admission(tight));
    assert.deepEqual(admission({ ...tight, around: null }), admission(tight));
    // Memory that cannot be read holds nothing back, inside a job or not.
    assert.equal(admission({ ...tight, availableMB: null, around: ['u-tests'] }).kind, '');
  });

  test('every job around it counts as one with it', () => {
    const build = { ...other, unit: 'u-build', currentMB: 200 };
    const both = { availableMB: 5200, needMB: 1536, running: [tests, build] };
    // Knowing only the build it runs in, it would wait for the tests that wait for the build.
    const half = admission({ ...both, around: ['u-build'] });
    assert.deepEqual(
      [half.ok, half.hopeless, half.reason],
      [false, false, 'needs 1.5G, free for jobs 698M as a part of build'],
    );
    const whole = admission({ ...both, around: ['u-tests', 'u-build'] });
    assert.deepEqual([whole.ok, whole.kind, whole.freeForJobsMB], [true, 'inside', 3152]);
  });

  test('it does not wait behind the jobs that wait: one of them may wait for the job it runs in', () => {
    assert.equal(admission({ ...tight, around: ['u-tests'], aheadMB: 2560 }).kind, 'inside');
    // With room by the numbers only the queue stood in its way, and the start says that.
    const roomy = { ...tight, availableMB: 9000, aheadMB: 6000 };
    const first = admission({ ...roomy, around: ['u-tests'] });
    assert.deepEqual([first.ok, first.kind, first.freeForJobsMB], [true, 'first', 6952]);
    // A job of its own does wait: what is kept for those before it is not its to take.
    const late = admission({ ...roomy, running: [] });
    assert.equal(late.ok, false);
    assert.match(late.reason, /of which 5\.9G is kept for jobs that have waited longer$/);
  });

  test('what another job holds still counts, and only such a job gives memory back', () => {
    const beside = admission({ ...tight, running: [tests, other], around: ['u-tests'] });
    assert.deepEqual(
      [beside.ok, beside.kind, beside.hopeless, beside.reason],
      [false, 'memory', false, 'needs 1.5G, free for jobs 580M as a part of tests'],
    );
    // On a machine that is short the job it runs in is not waited for: it would never end first.
    const short = admission({ ...tight, availableMB: 3000, around: ['u-tests'] });
    assert.deepEqual(
      [short.ok, short.kind, short.hopeless, short.reason],
      [false, 'memory', true, 'needs 1.5G, free for jobs 952M as a part of tests'],
    );
  });

  // A second line: a job that is no part of this one's, in which a job of its own waits.
  const host = {
    ...{ label: 'build', unit: 'u-host', plain: true },
    ...{ reserveMB: 2560, currentMB: 100, ageS: 30 },
  };
  const lines = { availableMB: 6000, needMB: 2560, running: [tests, host], around: ['u-tests'] };

  test('the jobs in which a job waits are told apart from the jobs it waits for', () => {
    const running = [{ unit: 'a' }, { unit: 'b' }, { unit: 'x' }];
    assert.deepEqual(family(running, ['a'], ['x', 'a', 'gone']), {
      inside: [{ unit: 'a' }],
      hosting: [{ unit: 'x' }],
      others: [{ unit: 'b' }],
    });
    // Only a job that is itself a part of a job reads them: any other job waits for all.
    assert.deepEqual(family(running, [], ['x']), { inside: [], hosting: [], others: running });
    const scoped = [{ unit: 'ckit-mg-a-tests-1.scope' }, { unit: 'ckit-mg-b-build-2.scope' }];
    const told = family(scoped, ['ckit-mg-a-tests-1'], ['ckit-mg-b-build-2']);
    assert.deepEqual(told.hosting, [scoped[1]]);
    assert.deepEqual(told.others, []);
  });

  test('two lines would wait for each other: each for the job that waits for the other', () => {
    const stuck = admission(lines);
    assert.deepEqual(
      [stuck.ok, stuck.kind, stuck.hopeless, stuck.reason],
      [false, 'memory', false, 'needs 2.5G, free for jobs 1.5G as a part of tests'],
    );
  });

  test('a job in which a job of another line waits is not waited for, nor is its room held back', () => {
    assert.deepEqual(admission({ ...lines, hosts: ['u-host'] }), {
      ok: true,
      kind: 'inside',
      hopeless: false,
      freeForJobsMB: 3952,
      reason: '',
    });
    // The job it runs in is one of them to the other line, and its own all the same.
    assert.deepEqual(admission({ ...lines, hosts: ['u-tests'] }), admission(lines));
    // A job that is a part of no job waits for every job: each of them ends by itself.
    const apart = { ...lines, around: [] };
    assert.deepEqual(admission({ ...apart, hosts: ['u-host', 'u-tests'] }), admission(apart));
  });

  test('such a job gives nothing back either: without it the machine has room, or the wait is given up', () => {
    const short = admission({ ...lines, availableMB: 4000, hosts: ['u-host'] });
    assert.deepEqual(
      [short.ok, short.kind, short.hopeless, short.reason],
      [false, 'memory', true, 'needs 2.5G, free for jobs 1.9G as a part of tests'],
    );
    // A job that runs and waits for nothing still counts, and ends by itself.
    const beside = admission({ ...lines, running: [tests, host, other], hosts: ['u-host'] });
    assert.deepEqual(
      [beside.ok, beside.kind, beside.hopeless, beside.reason],
      [false, 'memory', false, 'needs 2.5G, free for jobs 1.8G as a part of tests'],
    );
  });

  test('where the system calls its memory normal it shares the turn of the job it runs in', () => {
    const mac = { availableMB: 3072, needMB: 1536, level: 'normal', running: [tests] };
    assert.deepEqual(admission({ ...mac, around: ['u-tests'] }), {
      ok: true,
      kind: 'alone',
      hopeless: false,
      freeForJobsMB: 1024,
      reason: '',
    });
    assert.equal(admission({ ...mac, around: ['u-tests'], aheadMB: 1536 }).kind, 'alone');
    // A job of another line runs: it ends by itself, so this one takes the turn after it.
    const light = { ...other, label: 'typecheck', reserveMB: 512, currentMB: 500 };
    const turn = admission({ ...mac, running: [tests, light], around: ['u-tests'] });
    assert.deepEqual(
      [turn.ok, turn.kind, turn.hopeless, turn.reason],
      [
        false,
        'turn',
        false,
        'needs 1.5G, free for jobs 1012M as a part of tests; waits for its turn',
      ],
    );
    const warned = admission({ ...mac, level: 'warning', around: ['u-tests'] });
    assert.deepEqual([warned.kind, warned.hopeless], ['memory', true]);
    assert.equal(
      warned.reason,
      'needs 1.5G, free for jobs 1.0G as a part of tests (the system reports memory pressure: warning)',
    );
    assert.equal(admission({ ...mac, level: 'critical', around: ['u-tests'] }).kind, 'pressure');
  });

  test('there two lines take turns: the job in which a job waits is no job that runs beside it', () => {
    const mac = { ...lines, availableMB: 3072, needMB: 1536, level: 'normal' };
    const stuck = admission(mac);
    assert.deepEqual([stuck.ok, stuck.kind, stuck.hopeless], [false, 'turn', false]);
    const turn = admission({ ...mac, hosts: ['u-host'] });
    assert.deepEqual([turn.ok, turn.kind, turn.freeForJobsMB], [true, 'alone', 1024]);
    // Under a warning the numbers decide, and they are short without that job as well.
    const warned = admission({ ...mac, level: 'warning', hosts: ['u-host'] });
    assert.deepEqual([warned.ok, warned.kind, warned.hopeless], [false, 'memory', true]);
  });
});

describe('a grant that follows the job', () => {
  test('a job wants more when little of its grant is left', () => {
    assert.equal(wantsMore({ grantMB: 3072, usedMB: 2500 }), false);
    assert.equal(wantsMore({ grantMB: 3072, usedMB: 2700 }), true);
    assert.equal(wantsMore({ grantMB: 512, usedMB: 300 }), false);
    assert.equal(wantsMore({ grantMB: 512, usedMB: 400 }), true);
    assert.equal(wantsMore({ grantMB: 128, usedMB: 40 }), false);
    assert.equal(wantsMore({ grantMB: 128, usedMB: 100 }), true);
  });

  test('a grant grows by a quarter, at least 512 MB, up to the cap and to what is free', () => {
    assert.equal(nextGrant({ grantMB: 400, capMB: 2500, freeMB: 5000 }), 912);
    assert.equal(nextGrant({ grantMB: 3000, capMB: 4200, freeMB: 5000 }), 3750);
    assert.equal(nextGrant({ grantMB: 4000, capMB: 4200, freeMB: 5000 }), 4200);
    assert.equal(nextGrant({ grantMB: 4150, capMB: 4200, freeMB: 5000 }), 4200);
    assert.equal(nextGrant({ grantMB: 3000, capMB: 4200, freeMB: 300 }), 3300);
    assert.equal(nextGrant({ grantMB: 3000, capMB: 4200, freeMB: 100 }), null);
    assert.equal(nextGrant({ grantMB: 3000, capMB: 4200, freeMB: -900 }), null);
    assert.equal(nextGrant({ grantMB: 4200, capMB: 4200, freeMB: 5000 }), null);
  });

  test('a long-running job may take its steps a little out of the floor, a batch job may not', () => {
    assert.equal(roomToGrow('serve', -200), 312);
    assert.equal(roomToGrow('chrome', 0), 512);
    assert.equal(roomToGrow('build', -200), -200);
    assert.equal(
      nextGrant({ grantMB: 2542, capMB: 4200, freeMB: roomToGrow('serve', -200) }),
      2854,
    );
    assert.equal(
      nextGrant({ grantMB: 2542, capMB: 4200, freeMB: roomToGrow('build', -200) }),
      null,
    );
  });

  test('a job that was held at its grant asks for the default of its label next time', () => {
    assert.equal(blockedSample('build', 600), 3072);
    assert.equal(blockedSample('build', 3500), 4012);
    assert.equal(blockedSample('unheard-of', 300), 1024);
  });

  test('an unused long-running job makes way for a batch job that has waited a while', () => {
    const now = 100_000;
    const build = { label: 'build', hopeless: false, since: now - 20_000 };
    assert.equal(yieldsTo({ idleSeconds: 70, waiters: [build], now }), build);
    assert.equal(yieldsTo({ idleSeconds: 30, waiters: [build], now }), null);
    assert.equal(
      yieldsTo({ idleSeconds: 70, waiters: [{ ...build, since: now - 5000 }], now }),
      null,
    );
    assert.equal(yieldsTo({ idleSeconds: 70, waiters: [{ ...build, hopeless: true }], now }), null);
    assert.equal(
      yieldsTo({ idleSeconds: 70, waiters: [{ ...build, label: 'chrome' }], now }),
      null,
    );
    assert.equal(yieldsTo({ idleSeconds: 70, waiters: [], now }), null);
    // A job started inside the unused one would end with it: there is nothing to make way for.
    const own = { ...build, around: ['u-other', 'u-serve'] };
    assert.equal(yieldsTo({ idleSeconds: 70, waiters: [own], now, unit: 'u-serve' }), null);
    assert.equal(yieldsTo({ idleSeconds: 70, waiters: [own, build], now, unit: 'u-serve' }), build);
    assert.equal(yieldsTo({ idleSeconds: 70, waiters: [own], now, unit: 'u-chrome' }), own);
  });

  test('a long-running job is trimmed to its use plus a margin that does not ask for more', () => {
    assert.equal(roomy({ grantMB: 4200, usedMB: 2030 }), true);
    assert.equal(roomy({ grantMB: 2600, usedMB: 2030 }), false);
    const target = trimTarget({ grantMB: 4200, usedMB: 2030 });
    assert.equal(target, 2542);
    assert.equal(wantsMore({ grantMB: target, usedMB: 2030 }), false);
    assert.equal(roomy({ grantMB: target, usedMB: 2030 }), false);
    assert.equal(trimTarget({ grantMB: 2600, usedMB: 2030 }), null);
    assert.equal(trimTarget({ grantMB: 2048, usedMB: 600 }), 1112);
  });
});

describe('a machine that runs short', () => {
  const full = { swapTotalMB: 1955, swapFreeMB: 0 };
  const series = (values, extra = full, stepMs = 500) =>
    values.map((availableMB, i) => ({ at: i * stepMs, availableMB, fullUs: 0, ...extra }));

  test('is critical when little memory has been available for two seconds with swap full', () => {
    assert.equal(machineCritical(series([565, 560, 555, 550, 545])), 'memory');
    assert.equal(machineCritical(series([565, 560, 555])), null);
    assert.equal(machineCritical(series([565, 560, 1500, 550, 545])), null);
    const roomySwap = { swapTotalMB: 17900, swapFreeMB: 9000 };
    assert.equal(machineCritical(series([565, 560, 555, 550, 545], roomySwap)), null);
  });

  test('is critical when memory falls fast towards nothing with swap full', () => {
    assert.equal(machineCritical(series([2000, 1900, 1800, 1700, 1600])), 'falling');
    assert.equal(machineCritical(series([2000, 1990, 1980, 1970, 1960])), null);
    assert.equal(machineCritical(series([6000, 5000, 4000, 3000])), null);
  });

  test('is critical when everything stalls on memory below the floor', () => {
    const stalling = (availableMB, sharePercent) =>
      [0, 1000, 2000, 3000].map((at) => ({
        at,
        availableMB,
        fullUs: at * 10 * sharePercent,
        swapTotalMB: 17900,
        swapFreeMB: 9000,
      }));
    assert.equal(machineCritical(stalling(1500, 20)), 'pressure');
    assert.equal(machineCritical(stalling(1500, 5)), null);
    assert.equal(machineCritical(stalling(5000, 60)), null);
    assert.equal(machineCritical(stalling(5000, 60), { floorMB: 6000 }), 'pressure');
  });

  test('where swap cannot be read, low memory alone proves nothing', () => {
    const unknown = { swapTotalMB: null, swapFreeMB: null };
    assert.equal(machineCritical(series([300, 300, 300, 300, 300, 300], unknown)), null);
    assert.equal(machineCritical([]), null);
    assert.equal(machineCritical([{ at: 0, availableMB: null }]), null);
  });

  test('where the system gives its own verdict, three seconds of critical are the proof', () => {
    const verdicts = (...levels) =>
      levels.map((level, i) => ({ at: i * 1000, availableMB: null, level }));
    const critical = Array(4).fill('critical');
    assert.equal(machineCritical(verdicts(...critical)), 'critical');
    assert.equal(machineCritical(verdicts(...critical.slice(1))), null);
    assert.equal(machineCritical(verdicts('critical', 'warning', ...critical)), 'critical');
    assert.equal(machineCritical(verdicts('critical', 'critical', 'warning', 'critical')), null);
    assert.equal(machineCritical(verdicts(...Array(8).fill('warning'))), null);
    assert.equal(machineCritical(verdicts(...critical, 'normal')), null);
  });

  test('a machine without any swap counts as one whose swap is full', () => {
    const none = { swapTotalMB: 0, swapFreeMB: 0 };
    assert.equal(machineCritical(series([565, 560, 555, 550, 545], none)), 'memory');
  });

  test('the job held at its grant is stopped first, then the youngest that can be run again', () => {
    const jobs = [
      { unit: 'serve', label: 'serve', grantMB: 2600, capMB: 4200, usedMB: 2030, bornMs: 100 },
      { unit: 'old-build', label: 'build', grantMB: 4096, capMB: 4500, usedMB: 3000, bornMs: 200 },
      { unit: 'tests', label: 'tests', grantMB: 2560, capMB: 3584, usedMB: 900, bornMs: 300 },
      { unit: 'chrome', label: 'chrome', grantMB: 1100, capMB: 1536, usedMB: 700, bornMs: 400 },
    ];
    assert.equal(shedVictim(jobs).unit, 'tests');
    const held = { ...jobs[1], usedMB: 4090 };
    assert.equal(shedVictim([jobs[0], held, jobs[2], jobs[3]]).unit, 'old-build');
    assert.equal(shedVictim([jobs[0], jobs[3]]).unit, 'chrome');
    assert.equal(shedVictim([{ ...jobs[2], usedMB: 100 }]), null);
    assert.equal(shedVictim([]), null);
  });

  test("a kill by the kernel is the cap's only when the job ran into its cap", () => {
    const job = { grantMB: 4096, capMB: 4096, peakMB: 900 };
    // A build starts with its grant at its cap: only the counters tell the two kills apart.
    assert.equal(killedAt({ ...job, ownHits: 0 }), 'machine');
    assert.equal(killedAt({ ...job, ownHits: 1 }), 'cap');
    assert.equal(killedAt({ ...job, nearbyHits: 0 }), 'machine');
    assert.equal(killedAt({ ...job, nearbyHits: 2 }), 'cap');
    assert.equal(killedAt({ ...job, ownHits: 0, nearbyHits: 2 }), 'machine');
    // Without a counter the grant decides, and what the job held close to its cap always does.
    assert.equal(killedAt(job), 'cap');
    assert.equal(killedAt({ ...job, grantMB: 2048 }), 'machine');
    assert.equal(killedAt({ ...job, nearbyHits: 0, peakMB: 4040 }), 'cap');
  });

  test('batch labels are run again, the others are not, and a test is given up on sooner', () => {
    assert.deepEqual(['typecheck', 'tests', 'build', 'verify-build'].map(isBatch), [
      true,
      true,
      true,
      true,
    ]);
    assert.deepEqual(['serve', 'chrome', 'install', 'default'].map(isBatch), [
      false,
      false,
      false,
      false,
    ]);
    assert.ok(blockedLimitMs('tests') < blockedLimitMs('build'));
  });
});
