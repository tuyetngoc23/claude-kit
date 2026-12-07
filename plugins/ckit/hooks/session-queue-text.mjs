// What the session queue tells Claude and the user while sessions work side by side in one
// directory. Texts only: who waits for whom is decided in session-queue-side.mjs.
import { listed, whyHeld } from '../src/lib/session-queue.mjs';

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const them = (files) => (files.length === 1 ? 'it' : 'them');
const hold = (files) => (files.length === 1 ? 'holds' : 'hold');
const AGAIN =
  'This is a wait, not a refusal, and it can come back many times over hours: make the same call again each time, at once, without counting the rounds and without reporting back';
const RELEASE = 'Only the user can let this session pass (`ckit queue release`).';

export const KEEP_CALL =
  'session queue: a call of this turn was held back for the other session in this directory and has not run. Make the same call again: it waits and runs when that session lets it. Stop only if the user told you not to wait.';

export function span(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

// Once in a turn, for a session that shares the directory.
export const sideNote = (who) =>
  `session queue: ${who} works in this directory at the same time. A call on a file that session did not change in its open turn never waits; a call on one it did waits until that turn is over. Read such a file again then, and build on its changes. A change in several steps, or in files that only work together, is made in drafts and put in at once: \`ckit draft take <files> --to <a folder in your scratchpad>\`, edit the copies, \`ckit draft put\`. To commit, stage with \`ckit stage\`: of a file both sessions changed it takes only your part.`;

export const waitersNote = (waiting) =>
  `session queue: ${plural(waiting, 'other session')} ${waiting === 1 ? 'waits' : 'wait'} for a place in this directory. One starts when a session here is done and the files it changed are committed and pushed. If the user's message asked for git, commit (\`ckit stage\`, then \`git commit\`) and push your work when it is done. If it did not, do not commit on your own: end your reply with one line that names the files left uncommitted.`;

// `held` is the other session as it was judged: `head` or `ticket`, `turn`, `pending`, `files`.
export const fileWait = (who, held) =>
  `session queue: not yet. ${who} ${whyHeld(held)} and changed ${listed(held.files)} in the turn it is in; this call would change ${them(held.files)} too. ${AGAIN}; it runs once that turn is over. Calls on other files are not held back. Do not make the change another way. ${RELEASE}`;

export const wideWait = (who, held) =>
  `session queue: not yet. This command changes the branch or the whole working tree, so it runs only while this session is alone in the directory. ${who} ${whyHeld(held)}. ${AGAIN}; it runs once that session is done and its work is committed and pushed, and no other session starts here until then. Do not reach the result another way. ${RELEASE}`;

export const stuck = (who) =>
  `session queue: this command needs the directory to itself, and ${who} waits for the same at this moment, so neither can run while both turns are open. Do not repeat the call: finish this turn without it and name the command in your reply as still to run. It can run once ${who} is done and its work is committed and pushed.`;

export function placeWait(holders, held, pushed) {
  const rule = pushed
    ? 'it runs once one of the sessions at work here is done and its work is committed and pushed'
    : 'it runs once the turn of one of the sessions at work here is over';
  const place = held ? ` This session is number ${held.place} of ${held.count} in the queue.` : '';
  return `session queue: no place in this directory yet. ${holders || 'Other sessions work here'}.${place} ${AGAIN}, because a turn that ends here leaves the user's request undone; ${rule}. Reading and searching are not held back. Do not make the change another way. ${RELEASE}`;
}

const reread = (files) =>
  files.length
    ? `Files changed in the meantime: ${listed(files, 20)}. Read`
    : 'The working tree may have changed in the meantime: read';

export const placed = ({ waitedMs, ahead, files, beside }) =>
  `session queue: this session waited ${span(waitedMs)} for ${ahead.join(', ')} and now works in this directory${beside ? `, next to ${beside}` : ''}. ${reread(files)} a file again before you edit it, because what you read before the wait may be out of date.`;

export const afterFileWait = ({ waitedMs, who, files }) =>
  files.length
    ? `session queue: this call waited ${span(waitedMs)} for ${who}, which changed ${listed(files, 20)}. Read ${them(files)} again before you edit, because what you read before the wait is out of date, and build on the changes of that session.`
    : `session queue: this call waited ${span(waitedMs)} for ${who}. The working tree may have changed in the meantime: read a file again before you edit it.`;

export const yielded = (who, files) =>
  `session queue: ${who} waits for this session while this call waits for ${listed(files)} of that one, so this call goes first. Read ${them(files)} again before you edit, and build on the changes of that session: do not undo them.`;

export const commandTouched = (who, files) =>
  `session queue: this command changed ${listed(files)}, which ${hold(files)} uncommitted changes of ${who}. If it was not meant to touch that work, tell the user. That session is told to read ${them(files)} again.`;

export const touchedByOther = (who, files) =>
  `session queue: a command of ${who} changed ${listed(files)}, which ${hold(files)} uncommitted changes of this session. Read ${them(files)} again before the next edit.`;

// `shared` are the files among them that hold changes of another session as well.
export function waitersLeft(waiting, pending, shared = []) {
  const state = pending.kind === 'unpushed' ? 'committed but not pushed' : 'not committed';
  const both = shared.length
    ? ` ${shared.length === 1 ? 'One' : shared.length} of them also ${hold(shared)} changes of another session: \`ckit stage\` puts the part of one session alone into a commit.`
    : '';
  return `ckit queue: ${plural(waiting, 'session')} ${waiting === 1 ? 'waits' : 'wait'} for a place here, and this one leaves ${plural(pending.files.length, 'file')} ${state}: ${listed(pending.files)}.${both} Ask it to commit and push, do it yourself, or let the next session start with \`ckit queue release\`.`;
}
