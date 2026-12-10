// What a Claude process holds in the session queues of other directories. A hook that handles a
// call for another clone of its repository leaves a ticket there: the tickets are the only record.
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_STATE_DIR, STATE_DIR } from './root.mjs';
import { readQueue } from './session-queue.mjs';

const PROJECTS = path.join(STATE_DIR, 'projects');
const WATCH_ID = /^[A-Za-z0-9_-]{1,128}$/;

// The directory a state folder belongs to, as its `root` marker says.
function rootOf(dir) {
  try {
    return fs.readFileSync(path.join(dir, 'root'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

// Every other directory with a session queue on this machine. `root` is null for a state folder
// without a marker: nothing can be started for a directory nobody can name.
export function otherQueues() {
  let names = [];
  try {
    names = fs.readdirSync(PROJECTS);
  } catch {
    return [];
  }
  const found = [];
  for (const name of names) {
    const dir = path.join(PROJECTS, name);
    const tickets = path.join(dir, 'queue', 'tickets');
    if (dir === PROJECT_STATE_DIR || !fs.existsSync(tickets)) continue;
    found.push({ root: rootOf(dir), dir, tickets });
  }
  return found;
}

// The tickets of the processes `pids` in the queues of other directories that still exist, each
// with the queue it stands in. A pid is no proof: the caller compares the start of the process.
export function heldElsewhere(pids) {
  const mine = new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 1));
  const held = [];
  if (!mine.size) return held;
  for (const { root, tickets } of otherQueues()) {
    if (!root || !fs.existsSync(root)) continue;
    const queue = readQueue(tickets);
    for (const ticket of queue) if (mine.has(ticket.data.pid)) held.push({ root, ticket, queue });
  }
  return held;
}

// The tickets of every other queue, a list for each: a ring of waits may lead through them.
export const farQueues = () => otherQueues().map(({ tickets }) => readQueue(tickets));

// The other directories whose queue watches the shell call `toolUseId`.
export function watchedElsewhere(toolUseId) {
  if (!WATCH_ID.test(toolUseId ?? '')) return [];
  const watched = ({ dir }) => fs.existsSync(path.join(dir, 'queue', 'watch', `${toolUseId}.json`));
  return otherQueues()
    .filter((queue) => queue.root && fs.existsSync(queue.root) && watched(queue))
    .map((queue) => queue.root);
}
