// What a commit says, whose address it shows and what its change holds: the checks on a commit
// that is about to be made, and on the commits a push would publish for the first time.
import os from 'node:os';
import {
  TYPES,
  agentLines,
  describeRule,
  messageRule,
  namesAgent,
  readMessage,
  repoRule,
  subjectProblem,
} from './commit-message.mjs';
import { setting } from './git-facts.mjs';
import {
  commitIdentity,
  hostOf,
  isHostsOwn,
  isNoreply,
  masked,
  publicHost,
  publicRemote,
} from './git-identity.mjs';
import { ask, deny, has } from './git-rules-base.mjs';
import { loginPattern, wordPattern } from './leak-patterns.mjs';
import { COMMIT_FORMAT, describe, inBoth, scanPatch, scanText } from './leaks.mjs';

export const MAX_COMMITS = 200;
const SCAN_MS = 1500;
const SHOWN = 3;
const NONE = Object.freeze({ deny: null, ask: null });
const LEAK_MODES = ['ask', 'deny', 'off'];
const OWN_RULE =
  'The user\'s rule is that a commit carries no such line, and it goes before Claude Code\'s own note about attribution: leave the line out. A repository that has to name its tools sets policy.agentAttribution to "allow".';
const UNCHECKED =
  'ckit could not check all of it (too large, or git answered too slowly): look at the rest yourself before you approve.';
const IN_HISTORY =
  'A line that is in a commit stays in the history even when a later commit removes it: to take it out, the commit has to be rewritten (amend or rebase, which ask the user).';

const strings = (value) =>
  Array.isArray(value)
    ? value
        .filter((entry) => typeof entry === 'string' && entry.trim())
        .map((entry) => entry.trim())
    : null;

// policy.* as the checks read it. A value nobody defined keeps the check on.
export function commitSettings(policy) {
  const given = policy ?? {};
  return {
    agent: given.agentAttribution !== 'allow',
    message: given.commitMessage ?? 'auto',
    hosts: strings(given.publicHosts) ?? ['github.com'],
    leaks: LEAK_MODES.includes(given.leaks) ? given.leaks : 'ask',
    words: strings(given.privateWords) ?? [],
  };
}

// The rule for commit messages in the repository of `ctx`: the config's, or the repository's own.
export function repositoryRule({ facts, rules }) {
  const chosen = rules.message;
  const fixed = chosen === 'off' || chosen === 'conventional' || typeof chosen === 'object';
  if (fixed) return messageRule(chosen);
  const where = facts.location();
  const own = repoRule(where.top, {
    hooksPath: setting(facts, 'core.hookspath'),
    template: setting(facts, 'commit.template'),
    gitDirs: [...new Set([where.gitDir, facts.commonDir()].filter(Boolean))],
  });
  return messageRule(chosen, own);
}

const unread = (why) =>
  `ckit cannot read the message of this command (${why}), and a message is checked before git takes it. Write it out with -m "…".`;
const credited = (lines) =>
  `The message credits an AI agent (${lines.map((line) => `"${line}"`).join(', ')}). ${OWN_RULE}`;
const authored = (who) =>
  `This command makes an AI agent the author or committer of the commit ("${who}"). The user's rule is that a commit names no agent: leave that out, and git's own user.name and user.email stand. A repository that has to name its tools sets policy.agentAttribution to "allow".`;

function misformed({ subject }, rule) {
  const shown = subject.length > 60 ? `${subject.slice(0, 60)}…` : subject;
  const how =
    rule.kind === 'types' && !rule.example
      ? ' This is the form for a repository without a rule of its own; policy.commitMessage in the ckit config of the repository sets another one.'
      : '';
  return `The subject "${shown}" does not have the form commit messages take here: ${describeRule(rule)}.${how}`;
}

const WHO = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];

// An agent as the author is the same credit as a trailer: what the command line sets is read.
function agentAsAuthor(p, env = []) {
  const set = [
    p.values.get('author')?.at(-1)?.text,
    ...env.filter((entry) => WHO.includes(String(entry.name).toUpperCase())).map((e) => e.value),
  ];
  return set.find((value) => typeof value === 'string' && namesAgent(value)) ?? null;
}

// The checks on the message alone, for a command that writes one into a merge or a tag.
export function messageChecks(p, ctx) {
  if (!ctx.rules?.agent) return null;
  const reasons = [];
  const who = agentAsAuthor(p, ctx.env);
  if (who) reasons.push(authored(who));
  const message = readMessage(p, { dir: ctx.dir });
  if (message.given && !message.known) reasons.push(unread(message.why));
  else if (message.given) {
    const lines = agentLines(message.text);
    if (lines.length) reasons.push(credited(lines));
  }
  return reasons.length ? deny(reasons.join('\n')) : null;
}

// `deny`: every reason to refuse the commit, in one verdict, so that one new try can mend all
// of them. `ask`: what only the user can decide.
export function commitChecks(p, ctx, busy = {}) {
  const { rules, facts } = ctx;
  if (!rules) return NONE;
  const reasons = [];
  const asks = [];
  const message = readMessage(p, { dir: ctx.dir });
  const rule = repositoryRule(ctx);
  const concludes = busy.merge || busy.pick || busy.revert || busy.rebase;
  // Trailers alone bring no subject: the message they are added to is not this command's.
  const formed =
    message.worded &&
    !concludes &&
    !has(p, 'fixup', 'squash') &&
    (rule.kind === 'types' || rule.kind === 'pattern');
  const who = rules.agent ? agentAsAuthor(p, ctx.env) : null;
  if (who) reasons.push(authored(who));
  if (message.given && !message.known) {
    if (rules.agent || formed) reasons.push(unread(message.why));
  } else if (message.given) {
    const lines = rules.agent ? agentLines(message.text) : [];
    if (lines.length) reasons.push(credited(lines));
    const problem = formed ? subjectProblem(message.text, rule) : null;
    if (problem) reasons.push(misformed(problem, rule));
  }
  const remote = rules.hosts.length ? publicRemote(facts.remoteUrls(), rules.hosts) : null;
  if (remote) {
    const identity = identityOfCommit(p, ctx, remote);
    reasons.push(...identity.reasons);
    asks.push(...identity.asks);
  }
  if (rules.leaks !== 'off') {
    const leak = leaksOfCommit(p, ctx, busy, message, remote);
    if (leak?.tier === 'deny') reasons.push(leak.reason);
    else if (leak) asks.push(leak);
  }
  return together(reasons, asks);
}

function together(reasons, asks) {
  return {
    deny: reasons.length ? deny(reasons.join('\n')) : null,
    ask: asks.length
      ? ask(asks.map((entry) => entry.reason).join('\n'), {
          person: asks.some((entry) => entry.person),
        })
      : null,
  };
}

function identityOfCommit(p, ctx, remote) {
  const { host } = remote;
  const who = commitIdentity(p, ctx);
  const reasons = new Set();
  const asks = new Set();
  const place = `This repository has a remote on ${host} ("${remote.name}"), where everyone can read the e-mail address of a commit`;
  for (const part of [who.author, who.committer]) {
    if (part.unreadable)
      reasons.add(
        `${place}, and ckit cannot read the address this command sets (${part.unreadable}). Leave it out: git's user.email is the address of a commit.`,
      );
    else if (!part.email) continue;
    else if (isNoreply(part.email, host)) {
      if (part.from === 'line')
        asks.add(
          `This command sets the address of the commit itself (${masked(part.email)}) instead of leaving it to git's user.email. Approve only if that is the user's own noreply address.`,
        );
    } else if (part.from === 'line')
      reasons.add(
        `${place}, and this command sets ${masked(part.email)} itself, which is no noreply address of ${host}. Leave it out; the user sets their address with git config.`,
      );
    else if (part.from === 'commit')
      reasons.add(
        `${place}, and the commit this one takes its author from carries ${masked(part.email)}. Once the user has set their noreply address, add --reset-author.`,
      );
    else
      reasons.add(
        `${place}, and this commit would carry ${masked(part.email)} (git's user.email here). Only the user changes that, for this repository: \`! git config user.email <their noreply address>\`; ${host} shows the address in its e-mail settings. Do not set another address on the command line. (policy.publicHosts lists the hosts this applies to.)`,
      );
  }
  return { reasons: [...reasons], asks: [...asks].map((reason) => ask(reason)) };
}

function userName() {
  try {
    return os.userInfo().username;
  } catch {
    return null;
  }
}

// What a scan looks for. `personal`: the text goes to a public host, where personal data counts.
export function leakOptions(rules, personal, login = userName()) {
  return {
    personal,
    login: personal ? loginPattern(login) : null,
    words: personal ? wordPattern(rules.words) : null,
  };
}

// The hook has seconds to answer: a scan stops when the time of the command line is used up.
function scanOptions(ctx, remote) {
  const left = ctx.facts.remaining?.() ?? SCAN_MS;
  return {
    ...leakOptions(ctx.rules, Boolean(remote), ctx.login),
    until: Date.now() + Math.max(200, Math.min(SCAN_MS, left)),
  };
}

const unique = (findings) => [
  ...new Map(
    findings.map((finding) => [`${finding.file}\0${finding.line}\0${finding.kind}`, finding]),
  ).values(),
];

function leaksOfCommit(p, ctx, busy, message, remote) {
  const { facts, rules } = ctx;
  const options = scanOptions(ctx, remote);
  let partly = false;
  const read = (args) => {
    const patch = facts.patch(args);
    if (!patch.ok) {
      partly = true;
      return [];
    }
    const result = scanPatch(patch.text, options);
    partly ||= result.truncated;
    return result.findings;
  };
  const words = [...p.positionals, ...p.paths];
  const tree = !facts.unborn();
  let findings;
  // A commit that concludes a merge holds the other side's changes: they are not its own.
  if (busy.merge) findings = inBoth(read(['--cached']), read(['--cached', 'MERGE_HEAD']));
  else if (has(p, 'all') && tree) findings = read(['HEAD']);
  else if (words.length && tree) {
    const named = words.some((word) => word.dynamic) ? [] : ['--', ...words.map((w) => w.text)];
    findings = [...(has(p, 'include') ? read(['--cached']) : []), ...read(['HEAD', ...named])];
  } else findings = read(['--cached']);
  if (message.given && message.known)
    findings.push(...scanText('the commit message', message.text, options).findings);
  findings = unique(findings);
  if (!findings.length && !partly) return null;
  const rows = [];
  if (findings.length)
    rows.push(
      `ckit found lines in this commit that look like secrets or private data${remote ? ` (the repository goes to ${remote.host}, where personal data counts too)` : ''}:`,
      ...describe(findings),
      'Approve only if every one of them is meant to be in the repository; otherwise say no and have the line taken out. `ckit leaks` shows the list again.',
    );
  if (partly) rows.push(UNCHECKED);
  const reason = rows.join('\n');
  return rules.leaks === 'deny' && findings.length ? deny(reason) : ask(reason, { person: true });
}

const some = (commits, name = false) => {
  const shown = commits
    .slice(0, SHOWN)
    .map((commit) => `${commit.sha.slice(0, 7)}${name ? ` (${commit.name})` : ''}`);
  return `${shown.join(', ')}${commits.length > SHOWN ? ` and ${commits.length - SHOWN} more` : ''}`;
};
const counted = (commits) => (commits.length === 1 ? '1 commit' : `${commits.length} commits`);

// Where a push to `remote` goes: `host` when that is a public host, and `known`, the remote's
// name when git has branches of it on record (null for a URL or a path given on the line).
export function pushTarget(facts, rules, remote) {
  const configured = facts.remoteUrls().filter((entry) => entry.name === remote);
  const urls = configured.length
    ? configured.filter((entry) => entry.push).map((entry) => entry.url)
    : [remote];
  const host = urls.map((url) => publicHost(hostOf(url), rules.hosts)).find(Boolean) ?? null;
  return { host, known: configured.length ? remote : null };
}

// The checks on the commits a push would bring to the remote for the first time. `sources` are
// the revisions it sends; commits the remote holds already are never looked at.
export function pushChecks(p, ctx, { remote, sources }) {
  const { rules, facts } = ctx;
  if (!rules || !sources.length) return NONE;
  const { host, known } = pushTarget(facts, rules, remote);
  if (rules.leaks === 'off' && !host) return NONE;
  const going = facts.outgoing(known, sources, MAX_COMMITS);
  if (!going?.commits.length) return NONE;
  const reasons = [];
  const asks = [];
  if (host) {
    const own = facts.ownEmails();
    const shows = (commit) =>
      [commit.email, commit.committer].filter(
        (email) => email && !isNoreply(email, host) && !isHostsOwn(email, host),
      );
    const open = going.commits.filter((commit) => shows(commit).length);
    const mine = open.filter((commit) =>
      shows(commit).some((email) => own.has(email.toLowerCase())),
    );
    const others = open.filter((commit) => !mine.includes(commit));
    if (mine.length)
      reasons.push(
        `git push would publish ${counted(mine)} on ${host} that show your own address ${masked(shows(mine[0])[0])} to everyone: ${some(mine)}. Give them your noreply address first: git commit --amend --reset-author --no-edit for the last commit, a rebase for more; both ask the user.`,
      );
    if (others.length)
      asks.push(
        ask(
          `git push would publish ${counted(others)} on ${host} whose author or committer address is no noreply address: ${some(others, true)}. By their address they are not yours; approve only if those addresses may be public.`,
          { person: true },
        ),
      );
  }
  if (rules.leaks !== 'off') {
    const leak = leaksOfPush(ctx, { remote, known, sources, host, more: going.more });
    if (leak?.tier === 'deny') reasons.push(leak.reason);
    else if (leak) asks.push(leak);
  }
  return together(reasons, asks);
}

function leaksOfPush(ctx, { remote, known, sources, host, more }) {
  const { facts, rules } = ctx;
  const patch = facts.outgoingPatch(known, sources, MAX_COMMITS, COMMIT_FORMAT);
  const result = patch.ok
    ? scanPatch(patch.text, scanOptions(ctx, host && { host }))
    : { findings: [], truncated: true };
  const partly = result.truncated || more;
  if (!result.findings.length && !partly) return null;
  const rows = [];
  if (result.findings.length)
    rows.push(
      `git push would publish lines that look like secrets or private data, in commits that "${remote}" does not hold yet:`,
      ...describe(result.findings),
      `${IN_HISTORY} Approve only if every one of them may be published.`,
    );
  if (partly) rows.push(UNCHECKED);
  const reason = rows.join('\n');
  return rules.leaks === 'deny' && result.findings.length
    ? deny(reason)
    : ask(reason, { person: true });
}

const noreplySet = (remote) =>
  [remote.author, remote.committer].every((email) => !email || isNoreply(email, remote.host));

// What the session start adds to the bundled policy text for one repository, as git-gate.mjs
// found it: only what differs from that text, so that most repositories add no line.
export function commitNotice({ repository, rules, message, remote }) {
  if (!repository) return [];
  const lines = [];
  if (message.kind === 'own')
    lines.push(
      `- Commit messages here follow the repository's own rule (${message.source}): read it before you write one.`,
    );
  else if (message.kind === 'off')
    lines.push('- Commit messages here have no set form (policy.commitMessage).');
  else if (message.kind === 'pattern' || message.types !== TYPES)
    lines.push(`- Commit messages here: ${describeRule(message)}.`);
  if (!rules.agent)
    lines.push(
      '- This repository allows a line that credits an AI agent (policy.agentAttribution).',
    );
  if (remote)
    lines.push(
      `- This repository goes to ${remote.host}, where everyone can read a commit: it carries the user's noreply address, which only the user sets (\`git config user.email\`). Never set an address on the command line.${noreplySet(remote) ? '' : " git's user.email here is not one yet, so a commit is refused until they set it: say so before you get there."}`,
    );
  if (rules.leaks === 'off')
    lines.push('- The check for secrets in a commit or a push is off here (policy.leaks).');
  return lines;
}

// The same for `ckit doctor`: what is in force, in lines for the user.
export function commitStatus({ repository, rules, message, remote }) {
  const form =
    message.kind === 'own'
      ? `left to ${message.source}`
      : message.kind === 'off'
        ? 'not checked'
        : describeRule(message);
  const lines = [
    `commit rules · message ${form} · agent lines ${rules.agent ? 'refused' : 'allowed'} · leaks ${rules.leaks} · public hosts ${rules.hosts.join(', ') || 'none'}${rules.words.length ? ` · ${rules.words.length} private word(s)` : ''}${repository ? '' : ' (a repository may set its own in its config)'}`,
  ];
  if (message.broken)
    lines.push(
      `  policy.commitMessage.pattern ${JSON.stringify(message.broken)} is no regular expression, so the default form applies`,
    );
  if (remote) {
    const shown = [...new Set([remote.author, remote.committer].filter(Boolean))].map(masked);
    lines.push(
      noreplySet(remote)
        ? `  remote ${remote.name} is on ${remote.host}: git's user.email here is a noreply address`
        : `  remote ${remote.name} is on ${remote.host} and git's user.email here is ${shown.join(' / ')}: a commit of Claude is refused until you set your noreply address (git config user.email <address>)`,
    );
  }
  return lines;
}

// The verdict of the other rules with what only the user can decide added to it. A refusal
// stands alone: its cause is mended first, and the question comes with the next try.
export function carried(verdict, extra) {
  if (!extra || verdict.tier === 'deny' || verdict.tier === 'read') return verdict;
  if (verdict.tier === 'ask')
    return {
      ...verdict,
      reason: `${verdict.reason}\n${extra.reason}`,
      person: Boolean(verdict.person || extra.person),
    };
  return verdict.taint ? { ...extra, taint: verdict.taint } : extra;
}
