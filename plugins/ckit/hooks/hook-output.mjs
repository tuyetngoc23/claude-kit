// What a hook handler needs to run beside another one. With policy.otherCheckouts "clones" an
// event is handled once for every clone a call works in, and the hook still gives one answer.
import os from 'node:os';
import path from 'node:path';
import { AWAY, canonical, ROOT } from '../src/lib/root.mjs';

let sink = null;

// The answer of a handler: printed as it always was, or kept for the hook that runs several.
export function emit(value) {
  if (sink) sink.push(value);
  else process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
}

// Runs `work` and returns what it would have printed, in order.
export async function collect(work) {
  const outer = sink;
  const answers = [];
  sink = answers;
  try {
    await work();
  } finally {
    sink = outer;
  }
  return answers;
}

class Halted extends Error {}
export const isHalt = (error) => error instanceof Halted;
let halted = false;
const waits = new Set();

// The pause between two looks at a queue. After `halt` it throws, at once and from then on: a
// handler that waits is stopped that way when another one has answered for the call.
export function pause(ms) {
  return new Promise((resolve, reject) => {
    if (halted) return reject(new Halted('halted'));
    const wait = { reject };
    wait.timer = setTimeout(() => {
      waits.delete(wait);
      resolve();
    }, ms);
    waits.add(wait);
  });
}

export function halt() {
  halted = true;
  for (const { timer, reject } of waits) {
    clearTimeout(timer);
    reject(new Halted('halted'));
  }
  waits.clear();
}

const home = canonical(os.homedir());

// `~/work/app` for a folder below the home directory: how a user names it.
export function shortPath(dir) {
  const rel = path.relative(home, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return dir;
  return `~/${rel.split(path.sep).join('/')}`;
}

// A handler that runs for another clone says which one: "this directory" is where the session
// started. The words below stand in every text of the queue for the place it speaks of.
export const PLACE = AWAY ? shortPath(ROOT) : '';
export const LEAD = PLACE ? `session queue (${PLACE}):` : 'session queue:';
export const IN_DIR = PLACE ? 'there' : 'in this directory';
export const HERE = PLACE ? 'there' : 'here';
export const THIS_DIR = PLACE ? 'that directory' : 'this directory';
export const THE_DIR = PLACE ? 'that directory' : 'the directory';
