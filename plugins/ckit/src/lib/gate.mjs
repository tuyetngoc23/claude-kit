// A directory as a short lock between processes: creating it is atomic, so one process holds it.
import fs from 'node:fs';

// A holder that died leaves its gate behind; one older than this is cleared for the next try.
export const GATE_SETTLE_MS = 2000;

// 'held': this process has the gate. 'busy': another has it. 'open': no gate can be made here.
function take(gate, settleMs) {
  try {
    fs.mkdirSync(gate);
    return 'held';
  } catch (error) {
    if (error.code !== 'EEXIST') return 'open';
    if (Date.now() - (mtime(gate) ?? Date.now()) > settleMs) remove(gate);
    return 'busy';
  }
}

// Runs `work` while holding `gate`, or answers false when another process holds it. Where no
// gate can be made, the work runs unguarded: a directory that cannot be written stops nobody.
export function gated(gate, work, { settleMs = GATE_SETTLE_MS } = {}) {
  const state = take(gate, settleMs);
  if (state === 'busy') return false;
  if (state === 'open') return work();
  try {
    return work();
  } catch {
    return false;
  } finally {
    remove(gate);
  }
}

// The same for work that must not be skipped: waits for a busy gate and lets an error of the
// work through. Returns `{ value }`, or null when the gate stayed busy for `waitMs`.
export function gatedWait(
  gate,
  work,
  { waitMs = 5000, pauseMs = 5, settleMs = GATE_SETTLE_MS } = {},
) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const state = take(gate, settleMs);
    if (state === 'open') return { value: work() };
    if (state === 'held') {
      try {
        return { value: work() };
      } finally {
        remove(gate);
      }
    }
    if (Date.now() >= deadline) return null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pauseMs);
  }
}

function remove(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // Somebody else removed or replaced it in the same moment.
  }
}

function mtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}
