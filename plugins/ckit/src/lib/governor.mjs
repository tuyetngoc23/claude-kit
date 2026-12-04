// A runner's watch over its job as a state machine: every tick reads the job and the machine and
// says what happened. Clock, readings and actions are passed in, so each rule runs in a test.
import {
  blockedLimitMs,
  isLongRunning,
  machineCritical,
  nextGrant,
  roomToGrow,
  roomy,
  shedVictim,
  trimTarget,
  wantsMore,
} from './grant.mjs';

export const FAST_MS = 250;
export const SLOW_MS = 1000;
// A job grows fastest right after its start.
const YOUNG_MS = 15_000;
const TRIM_AFTER_MS = 120_000;
const WINDOW_MS = 6000;
const STALLED_SHARE = 0.5;
const AT_GRANT = 0.97;
const RETRY_MS = 1000;
// A job that waits for memory this much of a tick still presses against its grant.
const PRESSING_SHARE = 0.1;
// Blocked is a job that pressed for the limit of its label and waited a quarter of that time.
const BLOCKED_SHARE = 0.25;
const QUIET_MS = 2000;
// The timeouts of tests are seconds long: what counts is the waiting that fell within one.
const BURST_MS = 10_000;

// `read.job()` answers { usedMB, currentMB, stallUs }, or null once the cgroup is gone. Without
// a cgroup (`enforced: false`) there is no grant to move, and only the machine is watched.
export function governor({
  unit,
  label,
  capMB,
  grantMB,
  floorMB,
  enforced = true,
  now = Date.now,
  read,
  act,
}) {
  const startedAt = now();
  const machine = [];
  let grant = grantMB;
  let highest = grantMB;
  let peak = 0;
  let used = 0;
  let last = null;
  let stalledMs = 0;
  let reached = false;
  const waits = [];
  let pressing = null;
  let roomySince = null;
  let refusedAt = -Infinity;
  let gaveUp = false;

  // Taken under the start lock: two jobs must not be given the same free memory.
  const extend = (at, events) => {
    if (!act.lock()) return false;
    try {
      const next = nextGrant({ grantMB: grant, capMB, freeMB: roomToGrow(label, read.free()) });
      if (next === null || !act.setGrant(next)) {
        refusedAt = at;
        return false;
      }
      grant = next;
      highest = Math.max(highest, grant);
      refusedAt = -Infinity;
      events.push({ type: 'extended', grantMB: grant });
      return true;
    } finally {
      act.unlock();
    }
  };

  const trim = (job, at, events) => {
    if (!isLongRunning(label) || !roomy({ grantMB: grant, usedMB: job.usedMB })) {
      roomySince = null;
      return;
    }
    roomySince ??= at;
    if (at - roomySince < TRIM_AFTER_MS) return;
    roomySince = null;
    const target = trimTarget({ grantMB: grant, usedMB: job.usedMB });
    if (target === null || !act.setGrant(target)) return;
    grant = target;
    events.push({ type: 'trimmed', grantMB: grant });
  };

  // A job presses against its grant until it is given more, falls below it or stops waiting.
  // One quiet tick does not end that: a job also sleeps and reads, so its waiting comes in bursts.
  const press = (still, pressed, waitedMs, at) => {
    if (!still) pressing = null;
    else if (pressed) {
      pressing ??= { since: at, waitedMs: 0 };
      pressing.waitedMs += waitedMs;
      pressing.lastAt = at;
    } else if (pressing && at - pressing.lastAt > QUIET_MS) pressing = null;
  };

  const watchJob = (job, at, events) => {
    used = job.usedMB;
    peak = Math.max(peak, used);
    act.assert(grant);
    const span = last ? at - last.at : 0;
    const waitedMs = last ? (job.stallUs - last.stallUs) / 1000 : 0;
    last = { at, stallUs: job.stallUs };
    // Waiting proves a short grant only at the grant: below it the whole machine is short, and
    // whether this job then has to stop is decided for all jobs together.
    const atGrant = grant < capMB && job.currentMB >= grant * AT_GRANT;
    reached = atGrant;
    const share = span > 0 ? waitedMs / span : 0;
    const pressed = atGrant && share >= PRESSING_SHARE;
    const held = atGrant && share >= STALLED_SHARE;
    if (atGrant && waitedMs > 0) waits.push({ at, ms: waitedMs });
    while (waits.length && at - waits[0].at > BURST_MS) waits.shift();
    stalledMs = Math.max(
      stalledMs,
      waits.reduce((sum, wait) => sum + wait.ms, 0),
    );
    // A job that waits at its grant asks for more whatever it uses: its page cache is short.
    const wants = grant < capMB && (pressed || wantsMore({ grantMB: grant, usedMB: job.usedMB }));
    const extended = wants && (held || at - refusedAt >= RETRY_MS) && extend(at, events);
    press(atGrant && !extended, pressed, waitedMs, at);
    const limit = blockedLimitMs(label);
    // Decided on a tick in which the job waited, and only after the machine refused it more: one
    // that has gone quiet is not stuck, and one that was never refused is not short of anything.
    const stuck =
      pressing?.lastAt === at && at - pressing.since >= limit && refusedAt >= pressing.since;
    if (stuck && pressing.waitedMs >= limit * BLOCKED_SHARE) {
      gaveUp = true;
      events.push({ type: 'blocked', grantMB: grant, usedMB: job.usedMB });
    } else trim(job, at, events);
    return grant < capMB && grant - job.usedMB < grant * 0.3;
  };

  // One job is stopped at a time: `claimShed` refuses while another runner has just stopped one.
  const watchMachine = (at, events) => {
    const sample = read.machine();
    if (!sample) return false;
    machine.push({ at, ...sample });
    while (at - machine[0].at > WINDOW_MS) machine.shift();
    const why = machineCritical(machine, { floorMB });
    const victim = why ? shedVictim(read.jobs()) : null;
    // Without a cgroup a runner can only stop its own job.
    if (victim && (enforced || victim.unit === unit) && act.claimShed(victim, why)) {
      act.kill(victim);
      events.push({ type: 'shed', unit: victim.unit, own: victim.unit === unit, why });
    }
    return sample.availableMB != null && sample.availableMB < floorMB;
  };

  return {
    tick() {
      const at = now();
      const events = [];
      const job = enforced && !gaveUp ? read.job() : null;
      const near = job ? watchJob(job, at, events) : false;
      const tense = watchMachine(at, events);
      const young = enforced && at - startedAt < YOUNG_MS;
      const fast = near || tense || young || pressing !== null;
      return { events, delayMs: fast ? FAST_MS : SLOW_MS };
    },
    state: () => ({
      grantMB: grant,
      highestMB: highest,
      usedMB: used,
      peakMB: peak,
      stalledMs,
      atGrant: reached,
    }),
  };
}
