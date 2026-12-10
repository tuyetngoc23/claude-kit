// The session guard's whole verdict on a shell command: the shell policy plus the install rules
// and, under policy.git "working-branches", the git rules.
import { gitMode, loadConfig } from './config.mjs';
import { canPrompt, INSTALL_WORD, installVerdict, isDependencyReason } from './install-rules.mjs';
import { machineLookup } from './installs.mjs';
import { evaluateCommand } from './policy.mjs';
import { IN_GIT, SESSION_ROOT } from './root.mjs';

// 'ask' unless the user switched the install rules off; a config that cannot be read stays strict.
export function installPolicy() {
  try {
    return loadConfig().policy?.installs === 'allow' ? 'allow' : 'ask';
  } catch {
    return 'ask';
  }
}

// "readonly" protects the checkout a session starts in, and outside a repository there is none.
// "working-branches" still applies the rules of whichever repository a command writes to.
export function gitPolicy() {
  let mode = 'readonly';
  try {
    // The mode of the directory the session started in, also for a call judged in another clone.
    mode = gitMode(loadConfig({ root: SESSION_ROOT }).policy?.git);
  } catch {
    mode = 'readonly';
  }
  return IN_GIT || mode === 'working-branches' ? mode : 'allow';
}

// `judgeCommand` with the git rules in place. They are loaded only for a line that holds a git
// write: a first reading with a probe instead of the rules tells whether it does.
export async function judgeShell(command, options = {}, who = {}) {
  const git = options.git ?? gitPolicy();
  if (git !== 'working-branches') return judgeCommand(command, { ...options, git });
  let wanted = false;
  const probe = () => {
    wanted = true;
    return { decision: 'deny', reason: '' };
  };
  const first = judgeCommand(command, { ...options, git, gitRules: probe });
  if (!wanted) return first;
  return judgeCommand(command, { ...options, git, gitRules: await loadGitRules(who) });
}

// `request` stands in for what the session's last message asked. Rules that cannot load, or
// that fail on a command, refuse: no git write goes through unjudged.
async function loadGitRules({
  sessionId = null,
  agent = false,
  request = null,
  promptId = null,
  transcriptPath = null,
} = {}) {
  const failed = (error) => ({
    decision: 'deny',
    reason: `session-guard could not apply its git rules (${error.message}); git writes stay blocked until it works again.`,
  });
  try {
    const { gitRulesFor } = await import('./git-gate.mjs');
    const { readRequest } = await import('./git-request.mjs');
    const turn = agent ? {} : { transcriptPath, extraWords: requestWords() };
    const asked = request ?? readRequest(sessionId, { promptId, ...turn });
    const gate = gitRulesFor({ sessionId, agent, request: asked });
    return (call) => {
      try {
        return gate(call);
      } catch (error) {
        return failed(error);
      }
    };
  } catch (error) {
    return () => failed(error);
  }
}

// The user's own words for a git request, for a message that only the transcript holds.
function requestWords() {
  try {
    return loadConfig().policy?.gitRequestWords;
  } catch {
    return [];
  }
}

const whyNobody = (mode) =>
  mode === 'auto'
    ? 'In the permission mode auto Claude Code answers this question by itself, and this one needs the yes of the user.'
    : `The current permission mode (${mode}) cannot ask the user.`;

export function judgeCommand(
  command,
  { installs = installPolicy(), mode = 'default', note = '', lookup, ...options } = {},
) {
  const policy = { ...evaluateCommand(command, options), notes: [] };
  // A change to the user's own settings needs their yes, whatever the install rules are set to.
  // Auto mode answers a hook's question by itself, so what cannot be undone is refused there too.
  const nobody = !canPrompt(mode) || (mode === 'auto' && policy.final);
  if (policy.consent && policy.decision === 'ask' && nobody)
    return {
      ...policy,
      decision: 'deny',
      reason: `${policy.reason}\n${whyNobody(mode)} Do not work around it: tell the user, who can run the command with \`! <command>\`.`,
    };
  if (installs === 'allow' || policy.decision === 'deny') return policy;
  const verdict = installVerdict(policy.installs, {
    mode,
    note,
    lookup: lookup ?? machineLookup(),
  });
  if (verdict.decision === 'deny') return { ...policy, decision: 'deny', reason: verdict.reason };
  if (verdict.decision === 'ask') {
    // The install prompt already says what a dependency change means; any other caution is kept.
    const other =
      policy.decision === 'ask' && !isDependencyReason(policy.reason) ? `\n${policy.reason}` : '';
    return {
      ...policy,
      decision: 'ask',
      reason: `${verdict.reason}${other}`,
      notes: verdict.notes,
    };
  }
  if (policy.decision || !policy.unparsed || !INSTALL_WORD.test(command)) return policy;
  return canPrompt(mode)
    ? {
        ...policy,
        decision: 'ask',
        reason:
          'install-guard: this command could not be read and it looks like it installs something. Approve only if you know what it does; otherwise have Claude split it into plain commands.',
      }
    : {
        ...policy,
        decision: 'deny',
        reason: `install-guard: this command could not be read, it looks like it installs something, and the current permission mode (${mode}) cannot ask the user. Split it into plain commands.`,
      };
}
