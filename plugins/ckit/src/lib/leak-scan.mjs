// The scans behind `ckit leaks` and the check of `ckit stage`: the patterns of the git guard,
// run by hand over a wider choice of text and without the few seconds a hook has.
import fs from 'node:fs';
import path from 'node:path';
import { gitFacts, gitRead } from './git-facts.mjs';
import { commitRulesInForce } from './git-gate.mjs';
import { leakOptions, MAX_COMMITS, pushTarget } from './git-rules-commit.mjs';
import { defaultRemote } from './git-rules-remote.mjs';
import { COMMIT_FORMAT, describe, scanPatch, scanText } from './leaks.mjs';

const BUDGET_MS = 60_000;
const LIST_MS = 30_000;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_FILE = 8 * 1024 * 1024;
export const SCOPES = ['changes', 'staged', 'outgoing', 'all'];

// A file as a whole. One that is large, binary or no plain file counts by its name alone.
function wholeFile(top, rel, options) {
  const file = path.join(top, rel);
  let text = '';
  let partly = false;
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size <= MAX_FILE) {
      const content = fs.readFileSync(file);
      if (!content.subarray(0, 8000).includes(0)) text = content.toString('utf8');
    } else partly = stat.isFile();
  } catch {
    return { findings: [], truncated: false };
  }
  const result = scanText(rel, text, { ...options, asFile: true });
  return { findings: result.findings, truncated: result.truncated || partly };
}

function listed(top, args) {
  const answer = gitRead(top, ['ls-files', '-z', '--full-name', ...args], { timeout: LIST_MS });
  return answer.status === 0 ? answer.out.split('\0').filter(Boolean) : null;
}

// `scope`: changes (uncommitted and new files), staged, outgoing (what a push would bring to
// `remote`) or all (every tracked file). Returns `{ error }` when it could not look.
export function scanRepository(dir, scope, { remote: named = null, config, login } = {}) {
  const facts = gitFacts(dir, { budgetMs: BUDGET_MS });
  const { top } = facts.location();
  if (!top) return { error: `${dir} is not inside a git work tree` };
  const found = commitRulesInForce(dir, { facts: () => facts, ...(config ? { config } : {}) });
  const { rules } = found;
  const parts = [];
  const patch = (args) => {
    const answer = facts.patch(args);
    parts.push(
      answer.ok ? scanPatch(answer.text, { ...options, maxBytes: MAX_BYTES }) : { failed: true },
    );
  };
  const files = (names) => {
    if (!names) parts.push({ failed: true });
    else for (const rel of names) parts.push(wholeFile(top, rel, options));
  };
  let host = found.remote?.host ?? null;
  let what;
  let options = leakOptions(rules, Boolean(host), login);
  if (scope === 'staged') {
    what = 'what is staged';
    patch(['--cached']);
  } else if (scope === 'all') {
    what = 'every tracked file';
    files(listed(top, []));
  } else if (scope === 'outgoing') {
    const remote = named ?? defaultRemote(facts, facts.head().branch, true);
    const target = pushTarget(facts, rules, remote);
    host = target.host;
    options = leakOptions(rules, Boolean(host), login);
    const going = facts.outgoing(target.known, ['HEAD'], MAX_COMMITS);
    if (!going) return { error: 'git could not list the commits that a push would send' };
    const count = going.commits.length;
    const lacking = `${target.known ? `"${remote}" does` : 'the remotes do'} not hold yet`;
    what = count
      ? `the ${count === 1 ? 'commit' : `${count} commits`} that ${lacking}`
      : `the commits that ${lacking} (there are none)`;
    if (count) {
      const log = facts.outgoingPatch(target.known, ['HEAD'], MAX_COMMITS, COMMIT_FORMAT);
      parts.push(
        log.ok ? scanPatch(log.text, { ...options, maxBytes: MAX_BYTES }) : { failed: true },
      );
    }
    if (going.more) parts.push({ failed: true });
  } else {
    what = 'the uncommitted changes';
    // Before the first commit there is no HEAD to compare with.
    for (const args of facts.unborn() ? [['--cached'], []] : [['HEAD']]) patch(args);
    files(listed(top, ['--others', '--exclude-standard']));
  }
  const seen = new Map();
  for (const finding of parts.flatMap((part) => part.findings ?? []))
    seen.set([finding.commit?.sha, finding.file, finding.line, finding.kind].join('\0'), finding);
  return {
    what,
    host,
    personal: Boolean(host),
    findings: [...seen.values()],
    truncated: parts.some((part) => part.failed || part.truncated),
  };
}

// The section the check of `ckit stage` adds, or null when nothing is staged that the commit
// would be asked about. The guard asks at the commit either way; this says so beforehand.
export function stagedLeaks(dir, options) {
  let result;
  try {
    result = scanRepository(dir, 'staged', options);
  } catch {
    return null;
  }
  if (result.error || !result.findings.length) return null;
  return {
    name: 'staged leaks',
    status: 'warn',
    detail: `${result.findings.length} line(s) or file(s) that look like secrets or private data; the commit asks the user about them`,
    items: describe(result.findings, { max: Infinity }).map((row) => row.trim()),
  };
}
