// The session guard itself: applies the git policy and the install rules to shell commands and
// records, per session, which files it changed. hooks/session-guard.mjs loads it for each event.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CACHE_CHANGE, noteAsked } from '../src/lib/cache-call.mjs';
import { loadConfig } from '../src/lib/config.mjs';
import { HERDR_CHANGE } from '../src/lib/herdr-profile.mjs';
import { gitPolicy, installPolicy, judgeShell } from '../src/lib/install-gate.mjs';
import { canPrompt, INSTALL_WORD } from '../src/lib/install-rules.mjs';
import { savePending, settlePending, TOOLBOX_BIN } from '../src/lib/installs.mjs';
import {
  baselineFile,
  isSessionId,
  pruneSessions,
  readManifest,
  recordChanges,
  ROOT,
  saveBaseline,
  toRepoPath,
} from '../src/lib/manifest.mjs';
import { MODEL_CHANGE } from '../src/lib/model-presets.mjs';
import { evaluateCommand } from '../src/lib/policy.mjs';
import { readPolicyText } from '../src/lib/policy-text.mjs';
import { QUEUE_CHANGE } from '../src/lib/session-queue-call.mjs';
import { STAGE_CHANGE } from '../src/lib/stage-call.mjs';
import {
  AWAY,
  claudePid,
  dropShell,
  ensureProjectState,
  IN_GIT,
  noteShell,
  QUEUE_DIR,
  readShell,
  SHELLS_DIR,
  shellQuote,
} from '../src/lib/root.mjs';
import { aliasLookup } from '../src/lib/shell-aliases.mjs';
import { upgradeState } from '../src/lib/upgrade.mjs';
import { emit } from './hook-output.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// A skill's inline command runs while the skill loads: it is judged like a shell call, but
// nobody can be asked there, so what would be a prompt becomes a refusal that says what to do.
const INLINE = 'PreSkillShellCommand';
const BEFORE_SHELL = new Set(['PreToolUse', INLINE]);
// The user's message opens a turn and a stop ends it: a git write runs unasked only in between.
const TURN_EVENTS = new Set(['UserPromptSubmit', 'Stop', 'StopFailure']);
// The events of a call, which may work in another clone of the repository than this directory.
const CALL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
const INLINE_NOTE =
  'This is an inline command of a skill: it runs while the skill loads, where nobody can be asked. If the command is needed, run it with the Bash tool, which asks the user.';
const GIT_WORD = /\bgit(\.exe)?\b/i;
const LOCAL_URL = /\b(localhost|127\.0\.0\.1|0\.0\.0\.0)\b|\[::1\]/;
// One call may record a whole tree of files; the ledgers of the first ones are opened.
const MAX_SHARED = 200;

export async function run(input) {
  if (!AWAY && (await elsewhere(input))) return;
  return here(input);
}

// With policy.otherCheckouts "clones" a call that works in another clone of the repository is
// judged and recorded there as well. False where only this directory is concerned.
async function elsewhere(input) {
  const tool = input?.tool_name;
  if (!CALL_EVENTS.has(input?.hook_event_name)) return false;
  if (!EDIT_TOOLS.has(tool) && tool !== 'Bash') return false;
  let places = [];
  let dispatch = null;
  try {
    if (loadConfig().policy?.otherCheckouts !== 'clones') return false;
    const across = await import('./checkout-dispatch.mjs');
    places = across.guestsOf('guard', input);
    // A watch the queue of a clone opened for this call is closed there, whatever the line
    // names once the command has run.
    if (tool === 'Bash' && input.hook_event_name !== 'PreToolUse') {
      const { watchedElsewhere } = await import('../src/lib/session-queue-across.mjs');
      places = [...new Set([...places, ...watchedElsewhere(input.tool_use_id)])];
    }
    dispatch = across.dispatch;
  } catch {
    return false;
  }
  if (!places.length) return false;
  await dispatch('guard', input, { run: here }, { places });
  return true;
}

async function here(input) {
  try {
    await handle(input);
  } catch (error) {
    // The hook that asked for this clone decides what a verdict that failed means.
    if (AWAY) throw error;
    const command = input?.tool_input?.command ?? '';
    const event = input?.hook_event_name;
    const shell = BEFORE_SHELL.has(event) && SHELL_TOOLS.has(input.tool_name);
    const consent = event !== INLINE && canPrompt(input?.permission_mode) ? 'ask' : 'deny';
    if (shell && GIT_WORD.test(command) && gitPolicy() !== 'allow')
      decide(
        'deny',
        `session-guard failed (${error.message}); git commands stay blocked until it works again.`,
        event,
      );
    else if (shell && INSTALL_WORD.test(command) && installPolicy() !== 'allow')
      decide(
        consent,
        `session-guard failed (${error.message}) and this command looks like it installs something; it needs the user's consent.`,
        event,
      );
    else if (shell && MODEL_CHANGE.test(command))
      decide(
        consent,
        `session-guard failed (${error.message}) and this command looks like it changes the model preset; it needs the user's consent.`,
        event,
      );
    else if (shell && HERDR_CHANGE.test(command))
      decide(
        consent,
        `session-guard failed (${error.message}) and this command looks like it changes the herdr profile; it needs the user's consent.`,
        event,
      );
    else if (shell && QUEUE_CHANGE.test(command))
      decide(
        consent,
        `session-guard failed (${error.message}) and this command looks like it lets a session pass in the queue; it needs the user's consent.`,
        event,
      );
    else if (shell && STAGE_CHANGE.test(command))
      decide(
        consent,
        `session-guard failed (${error.message}) and this command looks like it stages files for a commit; it needs the user's consent.`,
        event,
      );
    else if (shell && CACHE_CHANGE.test(command))
      decide(
        input?.permission_mode === 'auto' ? 'deny' : consent,
        `session-guard failed (${error.message}) and this command looks like it deletes leftovers from this machine; it needs the user's consent.`,
        event,
      );
  }
}

async function handle({
  hook_event_name: event,
  session_id: sessionId,
  tool_name: tool,
  tool_input: toolInput = {},
  tool_use_id: toolUseId,
  permission_mode: mode,
  cwd,
  agent_id: agentId,
  prompt,
  prompt_id: promptId,
  transcript_path: transcriptPath,
  stop_hook_active: stopActive,
  source,
}) {
  const tracked = isSessionId(sessionId);
  const changes = EDIT_TOOLS.has(tool) || SHELL_TOOLS.has(tool);
  // For another clone only a call is handled: the turn and the session belong to where it started.
  if (AWAY && !(changes && CALL_EVENTS.has(event))) return;
  // Before any path is looked at: a plan is written outside the repository.
  if (event === 'PreToolUse' && changes && tracked && !agentId && !AWAY)
    await followTurn(sessionId, promptId, transcriptPath);
  if (event === 'SessionStart') {
    await sessionStart(tracked ? sessionId : null, source);
  } else if (TURN_EVENTS.has(event)) {
    // A subagent's prompt and stop are not the user's turn.
    const turn = { prompt, promptId, transcriptPath, stopActive };
    if (tracked && !agentId) await markTurn(event, sessionId, turn);
  } else if (EDIT_TOOLS.has(tool)) {
    const rel = toRepoPath(toolInput.file_path ?? toolInput.notebook_path, { cwd: cwd || ROOT });
    if (!rel || !tracked) return;
    if (event === 'PreToolUse') {
      saveBaseline(sessionId, rel);
      await handOver(sessionId, [rel]);
    } else if (event === 'PostToolUse') await record(sessionId, [rel], event);
  } else if (SHELL_TOOLS.has(tool)) {
    const command = toolInput.command ?? '';
    const options = {
      cwd: cwd || ROOT,
      manifest: new Set(tracked ? readManifest(sessionId) : []),
      dialect: tool === 'PowerShell' ? 'powershell' : 'bash',
      git: gitPolicy(),
      aliases: aliasLookup(),
    };
    // The git rules need to know whose command this is and in which turn: a subagent may not
    // write with git, and a request counts only in the turn of the message that made it.
    const who = {
      sessionId: tracked ? sessionId : null,
      agent: Boolean(agentId),
      promptId,
      transcriptPath,
    };
    if (event === 'PreToolUse') {
      const asked = { ...options, mode, note: toolInput.description };
      if (AWAY) return awayShell(command, options, asked, who);
      const result = await judgeShell(command, asked, who);
      if (tracked) result.writes.forEach((rel) => saveBaseline(sessionId, rel));
      if (tracked && !result.decision) await handOver(sessionId, result.writes);
      if (result.decision === 'ask') savePending(toolUseId, sessionId, result.notes);
      // `ckit cache clean --plan` removes only where this notes that the user was asked about its
      // list. In auto mode nobody is: Claude Code answers the question by itself.
      if (result.decision === 'ask' && result.consent && mode !== 'auto')
        noteAsked(result.reason, sessionId);
      if (result.decision) decide(result.decision, result.reason);
      else if (tool === 'Bash') await refuseOtherCheckout(command, options.cwd);
    } else if (event === INLINE) {
      const result = await judgeShell(command, { ...options, mode }, who);
      const note = result.decision === 'ask' ? `\n${INLINE_NOTE}` : '';
      if (result.decision) decide('deny', `${result.reason}${note}`, event);
      else if (tool === 'Bash') await refuseOtherCheckout(command, options.cwd, event);
    } else {
      // Only a command that ran gets here, so an install the user declined is never recorded.
      if (!AWAY) settlePending(toolUseId);
      if (!tracked) return;
      const seen = await watched(toolUseId, sessionId);
      const rels = [...evaluateCommand(command, options).writes, ...(seen?.rels ?? [])];
      await record(sessionId, [...new Set(rels)], event, seen);
    }
  }
}

// A shell call judged for another clone it works in. Where the session started, the install rules
// were applied and every consent was asked: what is left to refuse here is a git write.
async function awayShell(command, options, asked, who) {
  const result = await judgeShell(command, { ...asked, installs: 'allow' }, who);
  const id = who.sessionId;
  if (id) result.writes.forEach((rel) => saveBaseline(id, rel));
  if (id && !result.decision) await handOver(id, result.writes);
  if (!result.decision || options.git !== 'working-branches') return;
  let gitWrite = false;
  const gitRules = () => {
    gitWrite = true;
    return { decision: 'deny', reason: '' };
  };
  evaluateCommand(command, { ...options, gitRules });
  if (gitWrite) decide(result.decision, result.reason);
}

// Notes whether the user's message asked for git, and forgets it when the turn is over. Nothing
// is printed: on these events output would reach the model or keep the turn from ending.
async function markTurn(
  event,
  sessionId,
  { prompt, promptId, transcriptPath, stopActive, source } = {},
) {
  const { clearRequest, noteCleared, noteRequest } = await import('../src/lib/git-request.mjs');
  if (event === 'UserPromptSubmit') {
    // First the turn as the transcript tells it: this message may have come into a running one.
    await followTurn(sessionId, promptId, transcriptPath, false);
    const extraWords = loadConfig().policy?.gitRequestWords;
    noteRequest(sessionId, prompt, { extraWords, promptId });
    return;
  }
  // After a clear the session may open with an approved plan, whose request carries over.
  if (event === 'SessionStart' && source === 'clear') return noteCleared(sessionId);
  const stop = { session_id: sessionId, prompt_id: promptId, stop_hook_active: stopActive };
  if (event === 'Stop' && (await queueKeepsTurn({ hook_event_name: event, ...stop }))) return;
  clearRequest(sessionId, Date.now(), promptId);
}

// A message typed while Claude works and an approved plan reach no prompt hook under their own
// turn: the transcript tells what they asked. When it cannot be read, the note stays as it is.
async function followTurn(sessionId, promptId, transcriptPath, deep = true) {
  try {
    if (gitPolicy() !== 'working-branches') return;
    const { settleTurn } = await import('../src/lib/git-request.mjs');
    const extraWords = loadConfig().policy?.gitRequestWords;
    settleTurn(sessionId, { promptId, transcriptPath, extraWords, deep });
  } catch {
    return;
  }
}

// The session queue sends back the stop of a session that still waits for its turn: that turn
// goes on, and so does what its message asked for. A queue that cannot answer keeps nothing.
async function queueKeepsTurn(input) {
  try {
    const { keepsTurn } = await import('./session-queue-handler.mjs');
    return await keepsTurn(input);
  } catch {
    return false;
  }
}

// What a command changed beyond the files its line names, where the session queue watched it
// for sessions that work side by side. An extra: when it fails, the line's files are recorded.
async function watched(toolUseId, sessionId) {
  try {
    if (!/^[\w-]{1,128}$/.test(toolUseId ?? '')) return null;
    if (!fs.existsSync(path.join(QUEUE_DIR, 'watch', `${toolUseId}.json`))) return null;
    const { afterShell } = await import('./session-queue-side.mjs');
    return await afterShell(toolUseId, sessionId);
  } catch {
    return null;
  }
}

// A file that two sessions changed has a ledger of who changed which part: this change starts
// a part of its own there. An extra: without it `ckit stage` tells the parts apart less finely.
async function handOver(sessionId, rels) {
  try {
    if (!IN_GIT || !rels.length || !fs.existsSync(path.join(QUEUE_DIR, 'ledger'))) return;
    const { handOverAll } = await import('../src/lib/ledger.mjs');
    handOverAll(sessionId, rels);
  } catch {
    return;
  }
}

// The ledger of a file starts when a second session comes to it, with what it held before.
async function openLedgers(sessionId, added, overlap) {
  try {
    const found = added.length ? overlap.sharedWith(sessionId, added.slice(0, MAX_SHARED)) : [];
    if (!found.length) return;
    const { open } = await import('../src/lib/ledger.mjs');
    for (const { rel, owners, dirty } of found)
      if (dirty !== null) open(rel, sessionId, dirty ? owners : [], baselineFile(sessionId, rel));
  } catch {
    return;
  }
}

// Files recorded for the first time are checked for the pending work of others, after the
// record is written. `seen` is what the queue's watch found: its line and the files it names.
async function record(sessionId, rels, event, seen = null) {
  const known = new Set(readManifest(sessionId));
  recordChanges(sessionId, rels);
  const added = rels.filter((rel) => !known.has(rel));
  const fresh = added.filter((rel) => !seen?.shared.includes(rel));
  const lines = [seen?.context];
  try {
    const overlap = added.length ? await import('../src/lib/overlap.mjs') : null;
    if (fresh.length) lines.unshift(overlap.foreignChanges(sessionId, fresh));
    if (overlap) await openLedgers(sessionId, added, overlap);
  } catch {
    lines.length = 1;
  }
  // The queue's watch has more to note about a file once it is recorded.
  await seen?.settle?.().catch(() => null);
  const additionalContext = lines.filter(Boolean).join('\n');
  if (!additionalContext) return;
  const hookSpecificOutput = { hookEventName: event, additionalContext };
  emit({ hookSpecificOutput });
}

// An extra check, loaded only for a command that names a local URL: when it fails, the git and
// install rules above have already been applied and stay untouched.
async function refuseOtherCheckout(command, cwd, event) {
  if (!LOCAL_URL.test(command)) return;
  try {
    const policy = loadConfig().policy;
    if (policy?.otherCheckoutPorts === 'allow') return;
    const { foreignServer } = await import('../src/lib/checkouts.mjs');
    // With the clones looked after, a line may also use the server of the clone it stands in.
    const found = foreignServer(command, { cwd, follow: policy?.otherCheckouts === 'clones' });
    const [code, own] = found?.from
      ? [found.from, `the own server of ${found.from}`]
      : ['this directory', "this directory's own server"];
    if (found)
      decide(
        'deny',
        `Blocked (other checkout): http://localhost:${found.port} is served from ${found.dir}, another checkout of this repository, so it does not show the code of ${code}. Use ${own}: \`ckit serve ensure -- <dev command>\` starts or reuses it and prints its URL. (policy.otherCheckoutPorts "allow" in the ckit config lifts this.)`,
        event,
      );
  } catch {
    return;
  }
}

async function sessionStart(sessionId, source) {
  ensureProjectState();
  pruneSessions();
  await exportEnv(source);
  // A new or resumed session has no request yet; after a compaction the turn simply goes on.
  if (sessionId && source !== 'compact') await markTurn('SessionStart', sessionId, { source });
  const lines = [`session-guard active (session ${sessionId ? sessionId.slice(0, 8) : 'unknown'})`];
  const git = gitPolicy();
  if (git === 'working-branches') lines.push(...(await gitNotice()));
  else if (!IN_GIT) lines.push('session-guard: not a git repository, git policy is off');
  else if (git === 'allow') lines.push('session-guard: git writes allowed (policy.git)');
  if (installPolicy() === 'allow')
    lines.push('session-guard: installs are not checked (policy.installs)');
  const { notice } = upgradeState();
  if (!notice) return emit(`${lines.join('\n')}\n`);
  // Plain output reaches only Claude; after an update the user has to read the notice as well.
  const additionalContext = [...lines, notice].join('\n');
  const hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext };
  emit({ systemMessage: notice, hookSpecificOutput });
}

// What Claude is told about git under "working-branches", ending with what holds for commits in
// this repository and the names protected here. Both are extras: unread, the rules stand alone.
async function gitNotice() {
  const text = readPolicyText(fileURLToPath(new URL('./git-policy.md', import.meta.url)));
  let names = '';
  let commits = [];
  try {
    const { describeProtected } = await import('../src/lib/git-branches.mjs');
    const { commitRulesInForce, protectedInForce } = await import('../src/lib/git-gate.mjs');
    const found = protectedInForce(ROOT);
    names = found.repository
      ? `- Protected branches here: ${describeProtected(found.patterns)}.`
      : `- This directory is not a git repository: the rules are those of the repository a command writes to. Protected in each unless its config says otherwise: ${describeProtected(found.patterns)}.`;
    const { commitNotice } = await import('../src/lib/git-rules-commit.mjs');
    commits = commitNotice(commitRulesInForce(ROOT));
  } catch {
    commits = [];
  }
  return [text, ...commits, names].filter(Boolean);
}

// Puts `ckit` on the Bash tool's PATH and tells it the root, so Bash and hooks agree on the
// project. ckit's tool folder goes last, so a temporary tool never shadows one of the machine.
async function exportEnv(source) {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (!envFile) return;
  const bin = fileURLToPath(new URL('../bin', import.meta.url));
  // A shell that follows knows where the session started, and drops a root it inherited.
  const root = (await shellStyle(source))
    ? ['unset CLAUDE_KIT_ROOT', `export CLAUDE_KIT_SESSION_ROOT=${shellQuote(ROOT)}`]
    : [`export CLAUDE_KIT_ROOT=${shellQuote(ROOT)}`];
  const lines = [
    `export PATH=${shellQuote(bin)}:"$PATH":${shellQuote(TOOLBOX_BIN)}`,
    ...root,
    'export GIT_OPTIONAL_LOCKS=0',
  ];
  fs.appendFileSync(envFile, `${lines.join('\n')}\n`);
}

// Whether the shell of this Claude process follows the checkout it stands in: what the setting
// policy.otherCheckouts said when the process started holds after a clear or a compaction too.
async function shellStyle(source) {
  try {
    const { isAlive, startTicks } = await import('../src/lib/scope.mjs');
    const born = startTicks(claudePid());
    const noted = readShell();
    if (noted && source !== 'startup' && String(noted.born) === String(born))
      return noted.follows === true;
    const follows = loadConfig().policy?.otherCheckouts === 'clones';
    if (!follows) {
      if (noted) dropShell();
      return false;
    }
    noteShell({ follows, born });
    // The notes of processes that are gone go with it; one that cannot be removed stays.
    for (const name of fs.readdirSync(SHELLS_DIR)) {
      const pid = Number(path.basename(name, '.json'));
      if (!isAlive(pid)) fs.rmSync(path.join(SHELLS_DIR, name), { force: true });
    }
    return true;
  } catch {
    return readShell()?.follows === true;
  }
}

function decide(permissionDecision, permissionDecisionReason, hookEventName = 'PreToolUse') {
  const hookSpecificOutput = { hookEventName, permissionDecision, permissionDecisionReason };
  emit({ hookSpecificOutput });
}
