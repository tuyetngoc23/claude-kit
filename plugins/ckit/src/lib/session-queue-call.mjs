// How `ckit queue` reads its words. The session guard and the command share this reading, so the
// user is asked for exactly the calls that take a session out of the queue. No imports on purpose.

// For a guard that crashed and can no longer read the command properly.
export const QUEUE_CHANGE = /\bckit\b[\s\S]*\bqueue\b[\s\S]*\brelease\b/;

const ASK =
  'session queue: this takes a session out of the queue of this directory, so the next session starts although the work of the one ahead may not be committed and pushed yet. `ckit queue status` shows who waits and why.';
const LITERAL =
  'session queue: write the command literally (no variables or command substitution), so the user can see which session it lets pass.';

export function queueCall(words) {
  const call = { words: [], json: false, help: false, unknown: null, dynamic: false };
  for (const word of words) {
    if (word.text === '--json') call.json = true;
    else if (word.text === '--help' || word.text === '-h') call.help = true;
    else if (!word.dynamic && word.text.startsWith('-')) call.unknown ??= word.text;
    else {
      call.words.push(word);
      call.dynamic ||= Boolean(word.dynamic);
    }
  }
  const [action, ...rest] = call.words;
  const name = action?.text ?? 'status';
  return {
    ...call,
    action: name,
    // A subcommand built from a variable may turn out to be `release`: it is judged as one.
    changes: Boolean(action?.dynamic) || name === 'release',
    words: rest.map((word) => word.text),
  };
}

export function queueVerdict(call) {
  if (call.help || !call.changes) return null;
  if (call.dynamic) return { decision: 'deny', reason: LITERAL };
  return { decision: 'ask', reason: ASK };
}
