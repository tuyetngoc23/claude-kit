// Sorts a call for sessions that work side by side in one directory: one that only looks, one
// that changes files it names, one that needs the directory to itself, and any other shell line.
import path from 'node:path';
import { DRAFT_PUT, draftFiles } from './draft-call.mjs';
import { evaluateCommand } from './policy.mjs';
import { canonical, ROOT } from './root.mjs';
import { nestedCheckout, ownPath } from './session-queue.mjs';
import {
  ckitReports,
  ckitWords,
  gitLooks,
  gitPasses,
  outside,
  powershellLooks,
  shellAway,
} from './session-queue-lookup.mjs';
import { readsOnly } from './timing.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// An install of these kinds rewrites the packages of the project under every session.
const PROJECT_INSTALLS = new Set(['project', 'no-save']);
const LOOK = Object.freeze({ kind: 'look', claims: [], watch: false });

// `ckit stage` writes to the index only, and a draft is taken, shown and dropped outside the tree.
function ckitLooks(words) {
  const [sub, action] = words.filter((word) => !word.startsWith('-'));
  return ckitReports(words) || sub === 'stage' || (sub === 'draft' && action !== 'put');
}

function also(program, args) {
  if (program === 'git') return gitLooks(args);
  const words = ckitWords(program, args);
  return words ? ckitLooks(words) : false;
}

// True when a git command runs in another clone, or in a checkout below this one: it changes
// nothing here. `call` is what the policy read of it; a directory it could not read counts as here.
function elsewhere(call, cwd) {
  if (call.unsure || (call.lost && !call.dirs.some((dir) => path.isAbsolute(dir)))) return false;
  const bases = call.lost ? call.cwds.slice(-1) : call.cwds;
  const dirs = (bases.length ? bases : [cwd]).map((base) =>
    call.dirs.reduce((at, next) => path.resolve(at, next), path.resolve(cwd, base)),
  );
  return dirs.every((dir) => {
    const rel = path.relative(ROOT, canonical(dir));
    return rel.startsWith('..') || path.isAbsolute(rel) || nestedCheckout(path.join(rel, 'x'));
  });
}

// `claims` are the files the call says it changes, as paths from the root; a directory stands
// for all below it. `watch`: the tree is compared before and after, because a line may write more.
export function classify(tool, input = {}, { cwd = ROOT, sessionId = null } = {}) {
  if (EDIT_TOOLS.has(tool)) {
    const rel = ownPath(input.file_path ?? input.notebook_path, { cwd });
    return rel ? { kind: 'files', claims: [rel], watch: false } : LOOK;
  }
  if (tool !== 'Bash' && tool !== 'PowerShell') return LOOK;
  const command = input.command ?? '';
  const bash = tool === 'Bash';
  // No hook can read which files `ckit draft put` writes: it claims every draft of the session.
  const drafts = DRAFT_PUT.test(command) ? draftFiles(sessionId) : [];
  const looks = bash
    ? readsOnly(command, { also, outside: outside(ROOT) })
    : !drafts.length && powershellLooks(command, { cwd });
  if (looks) return LOOK;
  // A line that works in another clone throughout needs no place in the queue of this one.
  if (bash && shellAway(command, { cwd, also })) return LOOK;
  let wide = false;
  const gitRules = (call) => {
    const rest = call.args.map((word) => word.text);
    wide ||= !gitPasses(call.sub, rest) && !elsewhere(call, cwd);
    return { decision: 'allow' };
  };
  const options = { cwd, dialect: bash ? 'bash' : 'powershell', git: 'working-branches', gitRules };
  let found = { writes: [], installs: [] };
  try {
    found = evaluateCommand(command, { ...options, manifest: new Set() });
  } catch {
    // A line the policy cannot read runs like a script: what it changed is looked at afterwards.
    wide = false;
  }
  if (wide || found.installs.some((install) => PROJECT_INSTALLS.has(install.kind)))
    return { kind: 'wide', claims: [], watch: false };
  const claims = [...new Set([...found.writes, ...drafts])].filter((rel) => !nestedCheckout(rel));
  return { kind: claims.length ? 'files' : 'other', claims, watch: bash };
}
