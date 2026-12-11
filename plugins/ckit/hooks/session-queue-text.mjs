// What the session queue tells Claude and the user while sessions work side by side in one
// directory. Texts only: who waits for whom is decided in session-queue-side.mjs.
import { listed, whyHeld } from '../src/lib/session-queue.mjs';
import { HERE, IN_DIR, LEAD, PLACE, THE_DIR } from './hook-output.mjs';

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const PLAIN = 'session queue:';
const CKIT = PLACE ? `ckit queue (${PLACE}):` : 'ckit queue:';
// A note that a session of another clone left there says "session queue:". Read by a session
// that started elsewhere, it names the clone.
export const naming = (note) =>
  PLACE && note.startsWith(PLAIN) ? `${LEAD}${note.slice(PLAIN.length)}` : note;
const them = (files) => (files.length === 1 ? 'it' : 'them');
const hold = (files) => (files.length === 1 ? 'holds' : 'hold');
// "a", "a and b", "a, b and c".
export const series = (names) =>
  names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const AGAIN =
  'This is a wait, not a refusal, and it can come back many times over hours: make the same call again each time, at once, without counting the rounds and without reporting back';
const RELEASE =
  'Only the user can let this session pass: `ckit queue release <session>` takes a session at work out of the queue, named as `ckit queue` prints it. A shell command they want to run at once they run themselves: give them its exact line for `! <command>`, and do not wrap it in a script.';

export const KEEP_CALL = `${LEAD} a call of this turn was held back for the other session ${IN_DIR} and has not run. Make the same call again: it waits and runs when that session lets it. Stop only if the user told you not to wait.`;
// `beside`: how many other sessions work here.
export const keepCall = (beside) =>
  beside > 1 ? KEEP_CALL.replace('the other session', 'another session') : KEEP_CALL;

export function span(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

// The first answer of a turn to a call that waits where a user watches: `what` it waits for and
// `who` is in the way. The session says so, and the same call then waits for a whole slice.
export const tellFirst = (what, who, sliceMs) =>
  `${LEAD} this call waits ${what}: ${who}. Tell the user so now in one line, in their language: whom this session waits for and why, and that \`ckit queue release <session>\` lets it pass, the session named as \`ckit queue\` prints it. Then make the same call again at once: it waits there, for up to ${span(sliceMs)} at a time, and runs when the wait is over. This is a wait, not a refusal: do not reach the result another way, and do not wrap a command in a script.`;

// `blocked` is the note of the wait a stopped hook left: `label`, `files`, `wide`.
export const stoppedWait = ({ label, files = [], wide }) =>
  `${LEAD} a call of this session was stopped while it waited ${wide ? `to be alone ${IN_DIR}, for ${label}` : `for ${label}${files.length ? `, which changed ${listed(files)}` : ''}`}. That call has not run. If the user asks why nothing happened, this is why, and \`ckit queue release <session>\` is theirs to run. Make the call again when the request still needs it: it waits again, and that is not a refusal.`;

// For the user, below the question of the session guard: their yes takes the place of the wait.
export const askNow = (reason, who, wide = false, many = false) =>
  `${reason}\n${LEAD} this command would wait: ${who}. With your yes it runs now, without that wait${wide ? `, and it changes the branch or the whole working tree under the session${many ? 's' : ''} at work ${HERE}` : ''}.`;

const DRAFTS =
  'A change in several steps, or in files that only work together, is made in drafts and put in at once: `ckit draft take <files> --to <a folder in your scratchpad>`, edit the copies, `ckit draft put`. To commit, stage with `ckit stage`';

// Once in a turn, for a session that shares the directory. `names`: the sessions beside it.
export const sideNote = (names) =>
  [names].flat().length > 1
    ? `${LEAD} ${series(names)} work ${IN_DIR} at the same time. A call on a file none of them changed in its open turn never waits; a call on one that a session did change waits until the turn of that session is over. Read such a file again then, and build on its changes. ${DRAFTS}: of a file several sessions changed it takes only your part.`
    : oneBeside([names].flat()[0]);

// A session that came while this turn already knew of the others.
export const alsoBeside = (names) =>
  `${LEAD} ${series(names)} ${names.length === 1 ? 'works' : 'work'} ${IN_DIR} as well now. The same holds for ${names.length === 1 ? 'that session' : 'them'}: a call on a file changed in an open turn of another session waits until that turn is over.`;

const oneBeside = (who) =>
  `${LEAD} ${who} works ${IN_DIR} at the same time. A call on a file that session did not change in its open turn never waits; a call on one it did waits until that turn is over. Read such a file again then, and build on its changes. A change in several steps, or in files that only work together, is made in drafts and put in at once: \`ckit draft take <files> --to <a folder in your scratchpad>\`, edit the copies, \`ckit draft put\`. To commit, stage with \`ckit stage\`: of a file both sessions changed it takes only your part.`;

export const waitersNote = (waiting) =>
  `${LEAD} ${plural(waiting, 'other session')} ${waiting === 1 ? 'waits' : 'wait'} for a place ${IN_DIR}. One starts when a session ${HERE} is done and the files it changed are committed and pushed. If the user's message asked for git, commit (\`ckit stage\`, then \`git commit\`) and push your work when it is done. If it did not, do not commit on your own: end your reply with one line that names the files left uncommitted.`;

// `held` is the other session as it was judged: `head` or `ticket`, `turn`, `pending`, `files`.
// `more` are further sessions in the way, each as `{ who, held }`.
export const fileWait = (who, held, more = []) =>
  more.length ? severalFiles([{ who, held }, ...more]) : oneFileWait(who, held);

const severalFiles = (all) =>
  `${LEAD} not yet. ${all.map(({ who, held }) => `${who} ${whyHeld(held)} and changed ${listed(held.files)} in the turn it is in`).join('; ')}; this call would change those files too. ${AGAIN}; it runs once those turns are over. Calls on other files are not held back. Do not make the change another way. ${RELEASE}`;

const oneFileWait = (who, held) =>
  `${LEAD} not yet. ${who} ${whyHeld(held)} and changed ${listed(held.files)} in the turn it is in; this call would change ${them(held.files)} too. ${AGAIN}; it runs once that turn is over. Calls on other files are not held back. Do not make the change another way. ${RELEASE}`;

export const wideWait = (who, held, more = []) =>
  more.length ? severalAtWork([{ who, held }, ...more]) : oneAtWork(who, held);

const severalAtWork = (all) =>
  `${LEAD} not yet. This command changes the branch or the whole working tree, so it runs only while this session is alone in ${THE_DIR}. ${all.map(({ who, held }) => `${who} ${whyHeld(held)}`).join('; ')}. ${AGAIN}; it runs once those sessions are done and their work is committed and pushed, and no other session starts ${HERE} until then. Do not reach the result another way. ${RELEASE}`;

const oneAtWork = (who, held) =>
  `${LEAD} not yet. This command changes the branch or the whole working tree, so it runs only while this session is alone in ${THE_DIR}. ${who} ${whyHeld(held)}. ${AGAIN}; it runs once that session is done and its work is committed and pushed, and no other session starts ${HERE} until then. Do not reach the result another way. ${RELEASE}`;

export const stuck = (who) =>
  `${LEAD} this command needs ${THE_DIR} to itself, and ${who} waits for the same at this moment, so neither can run while both turns are open. Do not repeat the call: finish this turn without it and name the command in your reply as still to run. It can run once ${who} is done and its work is committed and pushed.`;

export function placeWait(holders, held, pushed) {
  const free = pushed
    ? `it runs once one of the sessions at work ${HERE} is done and its work is committed and pushed`
    : `it runs once the turn of one of the sessions at work ${HERE} is over`;
  const rule = held?.alone ? 'it runs once the turn of that command is over' : free;
  const place = held ? ` This session is number ${held.place} of ${held.count} in the queue.` : '';
  return `${LEAD} no place ${IN_DIR} yet. ${holders || `Other sessions work ${HERE}`}.${place} ${AGAIN}, because a turn that ends here leaves the user's request undone; ${rule}. Reading and searching are not held back. Do not make the change another way. ${RELEASE}`;
}

const reread = (files) =>
  files.length
    ? `Files changed in the meantime: ${listed(files, 20)}. Read`
    : 'The working tree may have changed in the meantime: read';

export const placed = ({ waitedMs, ahead, files, beside }) =>
  `${LEAD} this session waited ${span(waitedMs)} for ${ahead.join(', ')} and now works ${IN_DIR}${beside ? `, next to ${beside}` : ''}. ${reread(files)} a file again before you edit it, because what you read before the wait may be out of date.`;

export const afterFileWait = ({ waitedMs, who, files }) =>
  files.length
    ? `${LEAD} this call waited ${span(waitedMs)} for ${who}, which changed ${listed(files, 20)}. Read ${them(files)} again before you edit, because what you read before the wait is out of date, and build on the changes of that session.`
    : `${LEAD} this call waited ${span(waitedMs)} for ${who}. The working tree may have changed in the meantime: read a file again before you edit it.`;

// `ring`: that session waits for this one through the waits of others.
export const yielded = (who, files, ring = false) =>
  `${LEAD} ${who} ${ring ? `cannot go on before this session does, because sessions ${HERE} wait for files of each other in a ring,` : 'waits for this session'} while this call waits for ${listed(files)} of that one, so this call goes first. Read ${them(files)} again before you edit, and build on the changes of that session: do not undo them.`;

export const commandTouched = (who, files) =>
  `${LEAD} this command changed ${listed(files)}, which ${hold(files)} uncommitted changes of ${who}. If it was not meant to touch that work, tell the user. That session is told to read ${them(files)} again.`;

export const touchedByOther = (who, files) =>
  `${LEAD} a command of ${who} changed ${listed(files)}, which ${hold(files)} uncommitted changes of this session. Read ${them(files)} again before the next edit.`;

// For each of two sessions at the end of its command: `who` ran the other one.
export const jointChange = (who, files) =>
  `${LEAD} a command of ${who} ran at the same time as this one, and ${listed(files)} changed while both ran: which of the two made the change cannot be told, so ${files.length === 1 ? 'the file is' : 'the files are'} recorded for both sessions. \`ckit stage\` leaves ${them(files)} out: name ${them(files)} in your reply, because the user decides who commits ${them(files)} (\`git add <file>\`).`;

// For the sessions at work beside a command that changed the branch or the whole working tree
// on the user's yes, without the wait to be alone.
export const wideRan = (who) =>
  `${LEAD} a command of ${who} that changes the branch or the whole working tree ran with the user's yes while this session was at work. Look at \`git status\` and read a file again before you edit it: what you read before may be out of date.`;

// `shared` are the files among them that hold changes of another session as well.
export function waitersLeft(waiting, pending, shared = []) {
  const state = pending.kind === 'unpushed' ? 'committed but not pushed' : 'not committed';
  const both = shared.length
    ? ` ${shared.length === 1 ? 'One' : shared.length} of them also ${hold(shared)} changes of another session: \`ckit stage\` puts the part of one session alone into a commit.`
    : '';
  return `${CKIT} ${plural(waiting, 'session')} ${waiting === 1 ? 'waits' : 'wait'} for a place ${HERE}, and this one leaves ${plural(pending.files.length, 'file')} ${state}: ${listed(pending.files)}.${both} Ask it to commit and push, do it yourself, or let the next session start with \`ckit queue release\`.`;
}
