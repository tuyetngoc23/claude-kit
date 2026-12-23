// How a run under the memory guard ended, whether the job then runs once more, and the lines
// that tell its caller.
import { isTestLabel, killedAt, reachedCap, STEP_MB, WHY } from '../lib/grant.mjs';
import { formatMB } from '../lib/memory.mjs';
import { forgetShed, readShed } from '../lib/queue.mjs';
import { oomdKilled, oomKilled } from '../lib/scope.mjs';

export const EX_TEMPFAIL = 75;
// A test that waited this long within a few seconds may have failed by its own timeouts.
const STALLED_FAIL_MS = 2000;

export const blockedStop = (grantMB) => ({
  kind: 'blocked',
  text: `was stopped: it needed more than the ${formatMB(grantMB)} it was granted and the machine had no more to give`,
});

export const shedStop = (why) => ({
  kind: 'shed',
  text: `was stopped to keep the machine responsive (${WHY[why] ?? why})`,
});

const KERNEL_STOP = {
  kind: 'shed',
  text: 'was killed by the kernel because the machine ran out of memory',
};

const OOMD_STOP = {
  kind: 'shed',
  text: "was killed by systemd-oomd because the user's programs were stalling on memory",
};

// A job stopped while it was held at its grant needed more than it had, whoever stopped it: its
// next run asks for more instead of being stopped at the same point.
export const starved = (memory, state) =>
  memory?.kind === 'blocked' || (memory?.kind === 'shed' && Boolean(state.atGrant));

// How a run ended: `memory` says why it was stopped for lack of memory (null when it ended by
// itself), `exceeded` that the kernel killed it at its cap.
export function ending({ job, budget, startedAt, result, exitCode, stats, state }) {
  const stopped = (memory) => ({ memory, exceeded: false });
  if (stats.memory) return stopped(stats.memory);
  const killed = result.signal === 'SIGKILL';
  if (killed) {
    // Another runner stopped this job and left word of why.
    const mark = readShed(job.scoped, job.unit);
    if (mark && mark.unit === job.unit && mark.at >= startedAt) {
      forgetShed(job.scoped, job.unit);
      return stopped(shedStop(mark.why));
    }
  }
  // Only a scope enforces the cap: without one a killed job says nothing about it.
  if (job.scoped && exitCode !== 0) {
    const cap = { grantMB: state.grantMB, capMB: budget.capMB, peakMB: stats.rawPeakMB };
    // The job's own cgroup is mostly gone before it can be asked: the journal then says that
    // the kernel killed, and the cgroup around it whether a job ran into its cap just then.
    const told = stats.oomKills > 0;
    const byKernel = told || (killed && oomKilled(job.unit, startedAt));
    const hits = { ownHits: told ? stats.ownOoms : null, nearbyHits: stats.capHits };
    if (byKernel && killedAt({ ...cap, ...hits }) === 'machine') return stopped(KERNEL_STOP);
    if (byKernel || (killed && reachedCap(cap))) return { memory: null, exceeded: true };
    if (killed && oomdKilled(job.unit, startedAt)) return stopped(OOMD_STOP);
  }
  // Only a run that ended by itself can have failed by a timeout: one that was stopped from
  // outside, by a release for instance, is not run again.
  const failed = !result.signal && exitCode !== 0;
  if (failed && isTestLabel(job.label) && state.stalledMs >= STALLED_FAIL_MS)
    return stopped({
      kind: 'stalled',
      text: `failed after it had stalled on memory for ${Math.round(state.stalledMs / 1000)}s, which makes the timeouts of tests fire`,
    });
  return { memory: null, exceeded: false };
}

// Callers read this line by its shape: label, exit code, seconds, peak and cap stay where they are.
export function finish({ label }, budget, outcome) {
  // A job that was stopped for memory did not fail by itself: 75 tells the caller to try later.
  const stopped = outcome.memory && outcome.memory.kind !== 'stalled';
  const exitCode = stopped ? EX_TEMPFAIL : outcome.exitCode;
  const granted = outcome.grantedMB === null ? '' : ` · granted ${formatMB(outcome.grantedMB)}`;
  console.log(
    `memory-guard: ${label} exit ${exitCode} in ${outcome.seconds}s · peak ${formatMB(outcome.peakMB)} (cap ${formatMB(budget.capMB)})${granted} · held at exit ${formatMB(outcome.heldMB)} · leftovers killed ${outcome.killed} · available ${formatMB(outcome.availableAtStart)} → ${formatMB(outcome.availableAfter)}`,
  );
  if (stopped)
    console.log(
      `memory-guard: ${label} ${outcome.memory.text}. The job itself did not fail: run it again when \`ckit guard status\` shows room for it, or narrow it.`,
    );
  else if (outcome.memory)
    console.log(
      `memory-guard: ${label} ${outcome.memory.text}. Run it again before trusting a failure by timeout.`,
    );
  else if (outcome.exceeded) {
    const above = formatMB(Math.max(outcome.peakMB, budget.capMB));
    // A cap that somebody set is theirs to change: the caller is told where it was set.
    const advice = budget.capFrom
      ? `The cap of ${formatMB(budget.capMB)} comes from ${budget.capFrom}, and the guard never raises a cap that somebody set. Leave it out to let the guard choose the cap, or set it above ${above} only if status shows room; otherwise narrow the job.`
      : `Rerun with --cap <MB> above ${above} only if status shows room; otherwise narrow the job.`;
    console.log(`memory-guard: the job exceeded its cap and was killed. ${advice}`);
  }
  return exitCode;
}

// One call of `ckit guard run`: the job runs, and once more where a run was stopped for memory
// or killed at a cap the guard chose. The steps come in as functions, so each rule runs in a test.
export async function runs(job, { again, waitMs }, steps) {
  let left = again;
  let waitLeftMs = waitMs;
  let killedAtMB = null;
  let stopped = null;
  for (;;) {
    const budget = steps.budget(killedAtMB);
    const waited = await steps.wait(budget, waitLeftMs);
    // Without another run the one that was stopped is the last, and its line says what happened.
    if (!waited.ok) return stopped ? finish(job, stopped.budget, stopped.outcome) : EX_TEMPFAIL;
    waitLeftMs -= waited.ms;
    const outcome = await steps.run(budget);
    const more = left > 0 && waitLeftMs > 0;
    // A cap is raised once in a call: a job that only grows is over after its second run.
    const mayRaise = more && outcome.exceeded && !budget.capFrom && killedAtMB === null;
    const raisedMB = mayRaise ? steps.budget(budget.capMB).capMB : 0;
    const raised = raisedMB - budget.capMB >= STEP_MB;
    if (!more || !(outcome.memory || raised)) return finish(job, budget, outcome);
    left--;
    stopped = { budget, outcome };
    if (raised) killedAtMB = budget.capMB;
    const after = `${outcome.seconds}s after its start`;
    console.log(
      raised
        ? `memory-guard: ${job.label} was killed by the kernel at its cap of ${formatMB(budget.capMB)}, ${after}. The guard chose that cap. It waits for memory and runs once more, with a cap of ${formatMB(raisedMB)}; the output above belongs to the run that was killed.`
        : `memory-guard: ${job.label} ${outcome.memory.text}, ${after}. It waits for memory and runs once more; the output above belongs to the run that stopped.`,
    );
    await steps.free(raised);
  }
}
