// How `ckit stage` reads its words, and what the session guard says to the call. The command
// writes to the index, so it is judged as `git add` is: unasked only in a turn that asked for git.
import { ROOT } from './root.mjs';

// For a guard that crashed and can no longer read the command properly.
export const STAGE_CHANGE = /\bckit["']?\s+stage\b(?![^;&|\n]*\s--(?:dry-run|check|help)\b)/;

const FLAGS = {
  '--dry-run': 'dryRun',
  '--check': 'check',
  '--no-check': 'noCheck',
  '--with-staged': 'withStaged',
  '--help': 'help',
  '-h': 'help',
};
const READ_ONLY =
  'ckit stage writes to the index, and git is read-only for Claude in this repository (policy.git "readonly" in the ckit config). Give the user the exact command to run instead.';
const LITERAL =
  'ckit stage: write the command literally (no variables or command substitution), so the user can see what it stages.';
const OTHER_SESSION =
  "ckit stage --session stages the changes of the session it names. A session stages its own work without it; another session's work is for that session or the user to stage.";

export function stageCall(words) {
  const call = { files: [], session: null, unknown: null, dynamic: false };
  let literal = false;
  for (let i = 0; i < words.length; i++) {
    const { text, dynamic } = words[i];
    call.dynamic ||= Boolean(dynamic);
    if (literal || dynamic || !text.startsWith('-')) call.files.push(text);
    else if (text === '--') literal = true;
    else if (text === '--session') call.session = words[++i]?.text ?? '';
    else if (Object.hasOwn(FLAGS, text)) call[FLAGS[text]] = true;
    else call.unknown ??= text;
  }
  return call;
}

// `state` is what the policy knows about the command line; null means the call may run.
export function stageVerdict(call, state = {}) {
  if (call.help || call.unknown) return null;
  if (call.dynamic) return { decision: 'deny', reason: LITERAL };
  if (call.dryRun || call.check || state.git === 'allow') return null;
  if (state.git !== 'working-branches' || !state.gitRules)
    return { decision: 'deny', reason: READ_ONLY };
  // ckit works in the session's own root wherever the line has moved to.
  const verdict = state.gitRules({
    sub: 'add',
    args: [],
    dirs: [],
    cwds: [ROOT],
    lost: null,
    unsure: null,
    fed: false,
    env: [...(state.env ?? []), ...(state.scoped ?? [])],
  });
  const reason = verdict.reason.replaceAll('git add', 'ckit stage');
  if (verdict.decision !== 'allow') return { decision: verdict.decision, reason };
  return call.session === null ? null : { decision: 'ask', reason: OTHER_SESSION };
}
