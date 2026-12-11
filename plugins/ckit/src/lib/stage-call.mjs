// How `ckit stage` reads its words, and what the session guard says to the call. The command
// writes to the index, so it is judged as `git add` is: unasked only in a turn that asked for git.
import os from 'node:os';
import path from 'node:path';
import {
  AWAY,
  canonical,
  gitToplevel,
  ROOT,
  rootInShell,
  SESSION_ROOT,
  shellFollows,
} from './root.mjs';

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
const UNREAD_ROOT =
  'ckit stage: ckit cannot tell which checkout CLAUDE_KIT_ROOT names on this line. Write it as an absolute path, or run `ckit stage` behind a `cd` into the checkout.';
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

// Where `ckit stage` would run, as `detect` in root.mjs finds its root: the one the command
// sets for itself, else the checkout the line stands in. `roots` is null when that is not known.
function placeOf(state) {
  const words = state.argv ?? [];
  const dirs = state.chain?.dirs ?? state.places ?? [ROOT];
  const lost = state.lost ?? null;
  // Before `stage`: a prefix of the command, or what `env` is given for it.
  const before = words.slice(
    0,
    Math.max(
      0,
      words.findIndex((word) => word.text === 'stage'),
    ),
  );
  const set = before.findLast((word) => /^CLAUDE_KIT_ROOT=/.test(word.text));
  const checkouts = (list) => [...new Set(list.map((dir) => gitToplevel(dir) ?? canonical(dir)))];
  if (set) {
    const text = set.text.slice(set.text.indexOf('=') + 1);
    if (/^\$(PWD|\{PWD\})$/.test(text)) return { roots: checkouts(dirs), lost };
    const value = text.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, os.homedir());
    const known = !/[$`]/.test(value) && path.isAbsolute(value);
    return { roots: known ? checkouts([value]) : null, lost: null };
  }
  if (!shellFollows()) return { roots: [SESSION_ROOT], lost: null };
  return { roots: [...new Set(dirs.map((dir) => rootInShell(SESSION_ROOT, dir)))], lost };
}

// `state` is what the policy knows about the command line; null means the call may run.
export function stageVerdict(call, state = {}) {
  if (call.help || call.unknown) return null;
  if (call.dynamic) return { decision: 'deny', reason: LITERAL };
  if (call.dryRun || call.check || state.git === 'allow') return null;
  // A shell with a pinned root runs ckit in the session's own root wherever the line stands.
  const exact = AWAY || shellFollows();
  const { roots, lost } = exact ? placeOf(state) : { roots: [ROOT], lost: null };
  // Asked for another clone: a call that does not run there is judged where the session started.
  if (AWAY && !roots?.includes(ROOT)) return null;
  if (state.git !== 'working-branches' || !state.gitRules)
    return { decision: 'deny', reason: READ_ONLY };
  if (!roots) return { decision: 'deny', reason: UNREAD_ROOT };
  const verdict = state.gitRules({
    sub: 'add',
    args: [],
    dirs: [],
    cwds: AWAY ? [ROOT] : roots,
    lost,
    unsure: null,
    fed: false,
    env: [...(state.env ?? []), ...(state.scoped ?? [])],
  });
  const reason = verdict.reason.replaceAll('git add', 'ckit stage');
  if (verdict.decision !== 'allow') return { decision: verdict.decision, reason };
  return call.session === null ? null : { decision: 'ask', reason: OTHER_SESSION };
}
