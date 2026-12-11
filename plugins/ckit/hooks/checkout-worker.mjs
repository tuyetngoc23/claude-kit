// One hook event handled for another clone of the repository a session started in, in a thread
// of its own: ckit reads its root once, when its modules load, and here that root is the clone.
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { ensureProjectState, PROJECT_STATE_DIR } from '../src/lib/root.mjs';
import { collect, halt, isHalt } from './hook-output.mjs';

const HANDLERS = { guard: './session-guard-handler.mjs', queue: './session-queue-handler.mjs' };
const DAY_MS = 86_400_000;
const { kind, input, visit = false } = workerData;
const text = (error) => (error instanceof Error ? error.message : String(error));

// No session starts in a clone that is only worked in from elsewhere, so the folders of its old
// sessions are cleared here, once a day.
async function pruneDaily() {
  const marker = path.join(PROJECT_STATE_DIR, 'pruned');
  const last = fs.statSync(marker, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (Date.now() - last < DAY_MS) return;
  fs.writeFileSync(marker, '');
  (await import('../src/lib/manifest.mjs')).pruneSessions();
}

parentPort.on('message', (message) => {
  if (message === 'halt') halt();
});

let handler = null;
let answer;
try {
  // The state of a clone no session started in has no marker of its root yet.
  ensureProjectState();
  if (kind === 'guard') await pruneDaily().catch(() => null);
  handler = await import(HANDLERS[kind]);
  const work = visit ? () => handler.visit?.(input) : () => handler.run(input);
  answer = { outputs: await collect(work) };
} catch (error) {
  answer = isHalt(error) ? { halted: true } : { error: text(error) };
  // A wait that was stopped leaves no note behind for the next call to report.
  if (answer.halted) await Promise.resolve(handler?.tidy?.(input)).catch(() => null);
}
parentPort.postMessage(answer);
parentPort.close();
