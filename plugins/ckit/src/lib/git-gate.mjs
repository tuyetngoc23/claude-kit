// Applies the git rules to the git writes of one command line: finds the repository each write
// would change, reads that repository's own config and turns the rules' verdict into the guard's.
import path from 'node:path';
import { gitMode, loadConfig } from './config.mjs';
import { describeProtected, isProtected, protectedBranches } from './git-branches.mjs';
import { gitFacts } from './git-facts.mjs';
import { publicRemote } from './git-identity.mjs';
import { knowsCommand } from './git-options.mjs';
import { commitSettings, repositoryRule } from './git-rules-commit.mjs';
import { judgeGitWrite } from './git-rules.mjs';
import { sharesOf } from './ledger.mjs';
import { otherSessions } from './overlap.mjs';
import { canonical, GIT_ROOT, ROOT, toPosix } from './root.mjs';

const BUDGET_MS = 4000;
const MAX_DIRS = 4;
const ANYWHERE = new Set(['init', 'clone', 'apply']);
const RANK = { read: 0, run: 1, ask: 2, deny: 3 };
const ALLOW = Object.freeze({ decision: 'allow', reason: '' });
const NOTHING = Object.freeze({ tier: 'read', reason: '' });
const deny = (reason) => ({ tier: 'deny', reason });
const TAINTS = {
  branch: 'switches or creates a branch',
  upstream: "changes a branch's upstream",
  repository: 'creates a repository or a work tree',
};
// What may be set for a git command: it leaves the repository, the settings and the programs git
// runs as they are. Without a pattern any value will do.
const ENV_ALLOWED = [
  [/^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)$/, null],
  [/^GIT_EDITOR$/, /^(true|:)$/],
  [/^GIT_MERGE_AUTOEDIT$/, /^(no|yes)$/],
  [/^GIT_(TERMINAL_PROMPT|OPTIONAL_LOCKS)$/, /^[01]$/],
  [/^GIT_PAGER$/, /^(cat|less)?$/],
  [/^GIT_TRACE\w*$/, /^(0|1|2|true|false)$/],
];
const NO_ANSWER =
  'git did not answer in time, so ckit cannot tell what this command would write. Run it again.';
const FED_ADD =
  'The files for git add come from xargs or find, so ckit cannot show which ones it would stage.';
const ALSO_UNASKED = "The user's message for this turn did not ask for a git operation either.";
const OWN_WAY = 'If the user wants it anyway, they run it themselves with `! git …`.';
const NOBODY =
  'Only the user can decide this, and this session runs without one (headless), so the command is refused. Do not work around it: put the list in your report.';

// The answer for a git write: `allow` (ckit stays silent), `ask` or `deny`, with the reason.
// Make one gate per command line: it remembers what an earlier git command of the line changes.
export function gitRulesFor({
  sessionId = null,
  agent = false,
  request = { requested: false, known: true },
  root = ROOT,
  facts = gitFacts,
  config = configOf,
  peers = otherSessions,
  shares = sharesOf,
  clock = Date.now,
  // A headless run answers a hook's question by itself: only here a person is known to answer.
  attended = process.env.CLAUDE_CODE_SESSION_ATTENDED !== '0',
} = {}) {
  let taint = null;
  let deadline = null;
  let sessions = null;
  let split = null;
  const read = new Map();
  const deps = {
    root,
    config,
    // Every directory of the line shares one time limit: the hook has to answer within seconds.
    facts: (dir) => {
      deadline ??= clock() + BUDGET_MS;
      if (!read.has(dir)) read.set(dir, facts(dir, { budgetMs: Math.max(1, deadline - clock()) }));
      return read.get(dir);
    },
    peers: () => (sessions ??= sessionId ? peers(sessionId) : []),
    shares: () => (split ??= sessionId ? shares(sessionId) : { mixed: [], staged: null }),
  };
  return (call) => {
    const refusal = refusedUnread(call, agent, taint);
    if (refusal) return { decision: 'deny', reason: refusal };
    let verdict = everywhere(call, deps);
    if (call.fed) verdict = stricter(verdict, { tier: 'ask', reason: FED_ADD });
    if (verdict.taint && verdict.tier !== 'deny') taint = verdict.taint;
    return answer(call.sub, verdict, request, attended);
  };
}

// What a commit of Claude has to keep to in one directory's repository, for the session start,
// `ckit doctor` and `ckit leaks`. `remote`: the remote on a public host, with the address in use.
export function commitRulesInForce(dir = ROOT, { facts = gitFacts, config = configOf } = {}) {
  const read = facts(dir);
  const where = read.location();
  const top = where.top ?? where.gitDir;
  const settings = config(top);
  const rules = commitSettings(settings.policy);
  const remote = top && rules.hosts.length ? publicRemote(read.remoteUrls(), rules.hosts) : null;
  return {
    repository: Boolean(top),
    mode: gitMode(settings.policy?.git),
    rules,
    message: repositoryRule({ facts: read, rules }),
    remote: remote && { ...remote, ...read.ident() },
  };
}

// The protected names of one directory's repository, for the session start and `ckit doctor`.
export function protectedInForce(dir = ROOT, { facts = gitFacts, config = configOf } = {}) {
  const read = facts(dir);
  const where = read.location();
  const top = where.top ?? where.gitDir;
  const settings = config(top);
  const remotes = top ? read.remotes() : [];
  const remoteDefaults = top ? read.remoteDefaults() : [];
  return {
    repository: Boolean(top),
    mode: gitMode(settings.policy?.git),
    remotes,
    remoteDefaults,
    patterns: protectedBranches({
      remoteDefaults,
      integrationBranch: settings.map?.integrationBranch,
      entries: settings.policy?.protectedBranches,
    }),
  };
}

// A remote's default branch is protected by itself only once git has recorded which one it is
// (refs/remotes/<remote>/HEAD); `git remote set-head <remote> --auto` records it.
export function remotesWithoutDefault(dir = ROOT, { facts = gitFacts } = {}) {
  const read = facts(dir);
  return read.remotes().filter((remote) => !read.isCommit(`refs/remotes/${remote}/HEAD`));
}

// Refusals that need no look at the repository: who runs the command, and whether ckit can
// tell where it runs and with which git.
function refusedUnread(call, agent, taint) {
  const { sub } = call;
  if (agent)
    return `git ${sub} writes to a repository, and a subagent may not do that: git writes belong to the main session, where the user decides. Put the exact command in your report instead.`;
  if (call.unsure)
    return `ckit cannot tell which repository this git ${sub} would write to (${call.unsure}). Run it as a plain git command; -C <path> names another directory.`;
  const set = (call.env ?? []).find(envRefused);
  if (set)
    return `git ${sub} would run with ${set.name} set on this command line, which can change the repository, the settings or the programs that git uses. Run the git command on its own, without it.`;
  if (call.lost && !call.dirs.some((dir) => path.isAbsolute(dir)))
    return `ckit cannot tell which directory this git ${sub} runs in (${call.lost}). Run it in a command of its own, or name the directory: git -C <path> ${sub} …`;
  if (call.fed && sub !== 'add')
    return `git ${sub} gets arguments from xargs or find, which ckit cannot see. Write the command out with its arguments.`;
  if (taint)
    return `An earlier git command on this line ${TAINTS[taint]}, and ckit can only judge git ${sub} by the state before the line runs. Run that step as a command of its own, then this one.`;
  return null;
}

function envRefused({ name, value, dynamic }) {
  const rule = ENV_ALLOWED.find(([names]) => names.test(String(name).toUpperCase()));
  if (!rule) return true;
  return Boolean(rule[1]) && (dynamic || !rule[1].test(value ?? ''));
}

// A line can reach its git command in more than one directory (`cd x; git …` runs where it
// started when the cd fails): the command is judged in each, and the strictest verdict stands.
function everywhere(call, deps) {
  const bases = call.lost ? call.cwds.slice(-1) : call.cwds;
  const dirs = [
    ...new Set(bases.map((base) => call.dirs.reduce((at, next) => path.resolve(at, next), base))),
  ];
  if (dirs.length > MAX_DIRS)
    return deny(
      `This command line may run git ${call.sub} in ${dirs.length} different directories. Run it in a command of its own.`,
    );
  let worst = NOTHING;
  for (const dir of dirs) {
    const verdict = inDirectory(dir, call, deps);
    if (!verdict) continue;
    const named = dirs.length > 1 && verdict.reason;
    worst = stricter(
      worst,
      named ? { ...verdict, reason: `In ${dir}: ${verdict.reason}` } : verdict,
    );
  }
  return worst;
}

// Null when the rules have nothing to say there: no repository, or one whose config allows all.
function inDirectory(dir, call, deps) {
  const { sub, args } = call;
  const facts = deps.facts(dir);
  const where = facts.location();
  if (!where.exists)
    return deny(
      `git ${sub} would run in ${dir}, which does not exist. Create it first, then run git in a command of its own.`,
    );
  if (facts.timedOut) return deny(NO_ANSWER);
  const top = where.top ?? where.gitDir;
  const settings = deps.config(top);
  const mode = gitMode(settings.policy?.git);
  if (mode === 'allow') return null;
  if (mode === 'readonly')
    return deny(
      `git is read-only for Claude in ${top ?? dir} (policy.git "readonly" in the ckit config of that repository). Give the user the exact command to run instead.`,
    );
  // Outside a repository git refuses most commands by itself. A few it runs anywhere, and so it
  // does every command the rules do not know, such as `git config --global`.
  if (!top && knowsCommand(sub) && !ANYWHERE.has(sub)) return null;
  const patterns = protectedBranches({
    remoteDefaults: top ? facts.remoteDefaults() : [],
    integrationBranch: settings.map?.integrationBranch,
    entries: settings.policy?.protectedBranches,
  });
  const view = sessionView(where.top, deps);
  const verdict = judgeGitWrite(
    { sub, args },
    {
      facts,
      isProtected: (name) => isProtected(name, patterns),
      foreign: view.foreign,
      others: view.others,
      mixed: view.mixed,
      othersStage: view.othersStage,
      prefix: (where.top && below(where.top, canonical(dir))) || '',
      // For the checks on what a commit says, shows and holds (git-rules-commit.mjs).
      rules: commitSettings(settings.policy),
      env: call.env ?? [],
      dir,
    },
  );
  return verdict.protected ? { ...verdict, patterns } : verdict;
}

// What the other sessions recorded, as paths from the repository's top level. A session records
// from its own root, which may be that top level, a package below it or a folder above it.
function sessionView(top, { root, peers, shares }) {
  const rebase = top ? rebaser(top, root) : null;
  const none = () => [];
  if (!rebase) return { foreign: none, others: none, mixed: none, othersStage: () => null };
  const moved = (files) => files.map(rebase).filter(Boolean);
  return {
    foreign: () => [...new Set(peers().flatMap((peer) => moved(peer.foreign)))],
    others: () =>
      peers()
        .map((peer) => ({ name: peer.name, files: moved(peer.files) }))
        .filter((peer) => peer.files.length),
    // Files that hold uncommitted changes of two sessions; `staged`: the index holds this
    // session's part of it alone.
    mixed: () =>
      shares()
        .mixed.map((entry) => ({ ...entry, file: rebase(entry.rel) }))
        .filter((entry) => entry.file),
    othersStage: () => {
      const { staged } = shares();
      return staged && { by: staged.by, files: moved(staged.files) };
    },
  };
}

function rebaser(top, root) {
  const down = below(top, root);
  if (down !== null) return (rel) => (down ? `${down}/${rel}` : rel);
  const up = below(root, top);
  if (up === null) return null;
  return (rel) => (rel.startsWith(`${up}/`) ? rel.slice(up.length + 1) : null);
}

// The path of `dir` below `top` with forward slashes: '' for the top itself, null elsewhere.
function below(top, dir) {
  const rel = path.relative(top, dir);
  return rel.startsWith('..') || path.isAbsolute(rel) ? null : toPosix(rel);
}

// Of two questions the one that needs a person stands: it carries the list they decide on.
function stricter(a, b) {
  const tied = RANK[b.tier] === RANK[a.tier] && b.person && !a.person;
  const worst = RANK[b.tier] > RANK[a.tier] || tied ? b : a;
  const taint = a.taint ?? b.taint;
  return taint && !worst.taint ? { ...worst, taint } : worst;
}

function answer(sub, verdict, request, attended) {
  if (verdict.tier === 'read') return ALLOW;
  if (verdict.tier === 'deny') {
    const list = verdict.patterns
      ? ` Protected in this repository: ${describeProtected(verdict.patterns)}. ${OWN_WAY}`
      : '';
    return { decision: 'deny', reason: `${verdict.reason}${list}` };
  }
  if (verdict.tier === 'ask') {
    if (verdict.person && !attended)
      return { decision: 'deny', reason: `${verdict.reason}\n${NOBODY}` };
    const reason = request.requested ? verdict.reason : `${verdict.reason} ${ALSO_UNASKED}`;
    return { decision: 'ask', reason };
  }
  if (request.requested) return ALLOW;
  return {
    decision: 'ask',
    reason: request.known
      ? `The user's message for this turn did not ask for a git operation, so git ${sub} needs their yes. Claude does not stage, commit, push or change branches on its own.`
      : `git ${sub} needs the user's yes: ckit has not seen a message of the user in this session. Right after an update its prompt hook is not loaded yet, and /reload-plugins or a restart loads it; from then on a git write asks only in a turn whose message did not ask for git.`,
  };
}

// The session's own config for its own repository, so that what `ckit config` shows is what
// applies there; any other repository is read through its own files.
function configOf(top) {
  return !top || top === GIT_ROOT || top === ROOT ? loadConfig() : loadConfig({ root: top });
}
