// The rules for git commands that exchange commits with a remote: push, fetch and pull. A
// protected branch is closed on the remote as it is in the checkout.
import { isTrue, setting } from './git-facts.mjs';
import {
  ANY,
  DETACHED,
  NAME,
  NO_ANSWER,
  PLACE,
  READ,
  REV,
  SHARED,
  TERMINAL,
  ask,
  deny,
  has,
  heads,
  last,
  locked,
  run,
  strictest,
  unreadable,
} from './git-rules-base.mjs';
import { carried, pushChecks } from './git-rules-commit.mjs';

const PUSH_REFUSED = {
  all: 'pushes every local branch, protected ones included',
  branches: 'pushes every local branch, protected ones included',
  mirror: 'overwrites every branch and tag on the remote',
  prune: 'deletes remote branches that have no local counterpart',
  'receive-pack': 'changes the program that runs on the remote',
  exec: 'changes the program that runs on the remote',
};
const PUSH_ASKED = [
  [['force', 'force-with-lease', 'force-if-includes'], 'can overwrite commits on the remote'],
  [['delete'], 'deletes a branch or tag on the remote'],
  [['tags', 'follow-tags'], 'publishes tags'],
  [['push-option'], 'sends a push option, which a server may take as an order to merge or deploy'],
  [['no-verify'], "skips the repository's pre-push hook"],
];

// Where a destination of a push lands on the remote. git matches `heads/x` and `HEAD` against the
// remote's refs in ways a branch name does not show, so those are not read as branches.
function remoteRef(dst) {
  if (dst.startsWith('refs/heads/')) return { branch: dst.slice('refs/heads/'.length) };
  if (dst.startsWith('refs/tags/')) return { tag: true };
  if (dst.startsWith('refs/')) return { other: true };
  if (/^(HEAD|@|refs|(heads|tags|remotes)(\/.*)?)$/.test(dst)) return { unclear: true };
  return { branch: dst };
}

// The remote a command uses when it names none; newer git falls back to the only remote there is.
export function defaultRemote(facts, branch, forPush) {
  const own = (key) => (branch ? setting(facts, `branch.${branch}.${key}`) : null);
  const configured = forPush
    ? (own('pushremote') ?? setting(facts, 'remote.pushdefault') ?? own('remote'))
    : own('remote');
  if (configured) return configured;
  const remotes = facts.remotes();
  return remotes.length === 1 ? remotes[0] : 'origin';
}

export function push(p, ctx) {
  const { facts } = ctx;
  if (has(p, 'dry-run')) return READ;
  for (const [flag, why] of Object.entries(PUSH_REFUSED))
    if (has(p, flag)) return deny(`git push --${flag} ${why}.`);
  const [named, ...specs] = [...p.positionals, ...p.paths];
  const place = named ?? last(p, 'repo');
  const bad = unreadable('push', [place], PLACE);
  if (bad) return bad;
  const head = facts.head();
  if (!head.known) return deny(NO_ANSWER);
  const remote = place?.text ?? defaultRemote(facts, head.branch, true);
  if (isTrue(setting(facts, `remote.${remote}.mirror`)))
    return deny(`Remote "${remote}" is a mirror: a push overwrites every branch and tag on it.`);
  const found = [];
  // `.` is this repository itself: the branches such a push writes are local ones.
  if (remote !== '.' && !facts.remotes().includes(remote))
    found.push(
      ask(`git push would send commits to "${remote}", which is not a remote of this repository.`),
    );
  for (const [flags, why] of PUSH_ASKED)
    if (has(p, ...flags))
      found.push(ask(`git push --${flags.find((flag) => has(p, flag))} ${why}.`));
  if (isTrue(setting(facts, 'push.followtags')) && !has(p, 'no-follow-tags'))
    found.push(ask('push.followTags is set, so git push also publishes tags.'));
  if (facts.config().has('push.pushoption'))
    found.push(ask('push.pushOption is set, so git push sends push options to the server.'));
  const submodules = last(p, 'recurse-submodules')?.text;
  if (submodules && !['check', 'no'].includes(submodules))
    found.push(ask('git push --recurse-submodules also pushes the submodules.'));

  const mapped = facts.config().has(`remote.${remote}.push`);
  const mode = (setting(facts, 'push.default') ?? 'simple').toLowerCase();
  const byUpstream = mode === 'upstream' || mode === 'tracking';
  const writes = [];
  // What the push sends: the commits among it that the remote lacks are looked at below.
  const sources = has(p, 'tags') ? ['--tags'] : [];
  for (let i = 0; i < specs.length; i++) {
    let text = specs[i].text;
    if (specs[i].dynamic) return unreadable('push', [specs[i]]);
    if (text === 'tag' && i + 1 < specs.length) {
      i++;
      const unnamed = unreadable('push', [specs[i]]);
      if (unnamed) return unnamed;
      sources.push(`refs/tags/${specs[i].text}`);
      found.push(ask('git push would publish a tag.'));
      continue;
    }
    if (text.startsWith('+')) {
      found.push(ask('A refspec that starts with + can overwrite commits on the remote.'));
      text = text.slice(1);
    }
    if (text.includes('*') || text.startsWith('^'))
      return deny(
        'git push with a wildcard or a negative refspec writes branches that ckit cannot list.',
      );
    const cut = has(p, 'delete') ? -1 : text.indexOf(':');
    const src = has(p, 'delete') ? '' : cut < 0 ? text : text.slice(0, cut);
    let dst = has(p, 'delete') ? text : cut < 0 ? null : text.slice(cut + 1);
    if (dst === '')
      return deny('git push with ":" or an empty destination does not name one branch to write.');
    if ((src && !REV.test(src)) || (dst !== null && !NAME.test(dst)))
      return deny(`git push: "${specs[i].text}" is not a plain branch, remote or commit name.`);
    if (src) sources.push(src);
    if (dst === null) {
      if (src === 'HEAD' || src === '@') {
        if (!head.branch)
          return deny(
            'HEAD is detached: write the push as HEAD:<branch> to say which branch it writes.',
          );
        dst = head.branch;
      } else if (src.startsWith('refs/')) dst = src;
      else {
        const kind = facts.kind(src);
        if (kind.tag) found.push(ask(`git push would publish tag "${src}".`));
        if (kind.tag && !kind.branch) continue;
        dst = src;
        // A bare name of a local branch is the one form whose destination configuration can move.
        if (kind.branch && mapped)
          return deny(
            `remote.${remote}.push decides where "${src}" goes on the remote. Write the push as ${src}:<branch>.`,
          );
        if (kind.branch && byUpstream) dst = facts.branch(src).upstreamRef || src;
      }
    }
    writes.push({ dst, removes: !src });
  }
  if (!specs.length && !has(p, 'tags', 'delete')) {
    if (mapped)
      return deny(
        `remote.${remote}.push decides what a plain git push sends. Name the branch: git push ${remote} HEAD.`,
      );
    if (mode === 'matching' || mode === 'nothing')
      return deny(
        `push.default is "${mode}", so a plain git push does not send just the current branch. Name the branch: git push ${remote} HEAD.`,
      );
    if (!head.branch) return deny('HEAD is detached: a plain git push has no branch to send.');
    // Under "simple" git sends the branch under its own name or refuses; only "upstream" renames.
    const upstream = byUpstream ? facts.branch(head.branch).upstreamRef : '';
    writes.push({ dst: upstream || head.branch, removes: false, plain: true });
    sources.push('HEAD');
  }
  for (const { dst, removes, plain } of writes) {
    const target = remoteRef(dst);
    if (target.unclear)
      return deny(
        `git push to "${dst}" does not say plainly which branch it writes. Write the destination as a branch name.`,
      );
    if (target.tag) found.push(ask('git push would publish or delete a tag.'));
    else if (target.other)
      found.push(ask(`git push would write "${dst}", which is neither a branch nor a tag.`));
    else if (locked(ctx, target.branch))
      return deny(
        `git push would write protected branch "${target.branch}" on "${remote}".${plain ? ` To push the current branch under its own name: git push -u ${remote} HEAD.` : ''}`,
        { protected: target.branch },
      );
    else if (removes)
      found.push(ask(`git push would delete branch "${target.branch}" on "${remote}".`));
  }
  const verdict = strictest([...found, run(has(p, 'set-upstream') ? { taint: 'upstream' } : {})]);
  // A push to `.` stays in this repository: nothing is published.
  if (remote === '.') return verdict;
  const extra = pushChecks(p, ctx, { remote, sources });
  return carried(strictest([extra.deny, verdict]), extra.ask);
}

const FETCH_REFUSED = {
  'update-head-ok': 'lets a fetch overwrite the branch that is checked out',
  refmap: 'decides where the fetched branches are written',
  stdin: 'takes its refspecs from input that ckit does not read',
  'upload-pack': 'changes the program that runs on the remote',
};

// What one refspec of a fetch or pull writes in this repository. Null when that is nothing but
// remote-tracking refs and FETCH_HEAD.
function fetchSpec(sub, spec, remote, forcedAll, ctx) {
  const { facts } = ctx;
  let text = spec;
  let forced = forcedAll;
  if (text.startsWith('+')) {
    forced = true;
    text = text.slice(1);
  }
  const cut = text.indexOf(':');
  if (text.startsWith('^') || cut < 0 || cut === text.length - 1) return null;
  const src = text.slice(0, cut);
  const dst = text.slice(cut + 1);
  if (dst.includes('*'))
    return dst.startsWith('refs/remotes/')
      ? null
      : deny(`git ${sub} with a wildcard would overwrite local branches or tags.`);
  if (!REV.test(src) || !NAME.test(dst))
    return deny(`git ${sub}: "${spec}" is not a plain branch, remote or commit name.`);
  if (/^([A-Z]+_)?HEAD$/.test(dst)) return deny(`git ${sub} would write "${dst}" itself.`);
  const full = dst.startsWith('refs/')
    ? dst
    : /^(heads|tags|remotes)\//.test(dst)
      ? `refs/${dst}`
      : `refs/heads/${dst}`;
  if (full.startsWith('refs/remotes/'))
    return full === `refs/remotes/${remote}/${heads(src)}`
      ? null
      : deny(`git ${sub} would write "${full}", which then no longer shows what the remote holds.`);
  if (full.startsWith('refs/tags/'))
    return forced ? ask(`git ${sub} would overwrite a local tag.`) : null;
  if (!full.startsWith('refs/heads/'))
    return ask(`git ${sub} would write "${full}", which is neither a branch nor a tag.`);
  const name = heads(full);
  const info = facts.branch(name);
  if (locked(ctx, name)) {
    const own = info.exists ? info.upstreamRemote === remote : facts.remotes().includes(remote);
    if (!forced && heads(src) === name && own && !info.worktree) return null;
    return deny(
      `git ${sub} would overwrite protected local branch "${name}". Only a fast-forward from its own upstream is allowed there, while no work tree has it open: git fetch <remote> ${name}:${name}.`,
      { protected: name },
    );
  }
  if (info.worktree)
    return deny(
      `Branch "${name}" is open in ${info.worktree}; git does not fetch into such a branch.`,
    );
  return forced ? ask(`git ${sub} would overwrite local branch "${name}".`) : null;
}

// The refspecs of a fetch or pull, the `tag <name>` shorthand left out.
function fetchSpecs(sub, words, remote, forcedAll, ctx) {
  const found = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i].text === 'tag' && i + 1 < words.length) i++;
    else found.push(fetchSpec(sub, words[i].text, remote, forcedAll, ctx));
  }
  return found;
}

// `--set-upstream` of a fetch or pull rewrites the upstream of the current branch.
function upstreamChange(p, ctx, branch) {
  if (!has(p, 'set-upstream')) return null;
  if (locked(ctx, branch))
    return deny(
      `git ${p.sub} --set-upstream would change the upstream of protected branch "${branch}".`,
      {
        protected: branch,
      },
    );
  return run({ taint: 'upstream' });
}

export function fetch(p, ctx) {
  const { facts } = ctx;
  if (has(p, 'dry-run')) return READ;
  for (const [flag, why] of Object.entries(FETCH_REFUSED))
    if (has(p, flag)) return deny(`git fetch --${flag} ${why}.`);
  const words = [...p.positionals, ...p.paths];
  const bad =
    unreadable('fetch', words.slice(0, 1), PLACE) ?? unreadable('fetch', words.slice(1), ANY);
  if (bad) return bad;
  const head = facts.head();
  if (!head.known) return deny(NO_ANSWER);
  const found = [upstreamChange(p, ctx, head.branch)];
  if (has(p, 'prune-tags'))
    found.push(ask('git fetch --prune-tags deletes local tags that the remote does not have.'));
  // With --all or --multiple every word names a remote, so nothing local is written.
  if (!has(p, 'all', 'multiple') && words.length > 1)
    found.push(...fetchSpecs('fetch', words.slice(1), words[0].text, has(p, 'force'), ctx));
  return strictest([...found, run()]);
}

// Whether a pull or merge takes from the branch's own upstream: no source at all, or exactly it.
function ownSource(words, branch, info, facts) {
  if (!words.length) return true;
  const [remote, ref, ...rest] = words.map((word) => word.text);
  if (rest.length) return false;
  if (!ref) return Boolean(info.upstreamRemote) && remote === info.upstreamRemote;
  if (info.upstreamRemote && info.upstreamRef)
    return remote === info.upstreamRemote && `refs/heads/${heads(ref)}` === info.upstreamRef;
  return facts.remotes().includes(remote) && heads(ref) === branch;
}

export function pull(p, ctx) {
  const { facts } = ctx;
  if (has(p, 'dry-run')) return READ;
  for (const flag of ['upload-pack', 'refmap'])
    if (has(p, flag)) return deny(`git pull --${flag} ${FETCH_REFUSED[flag]}.`);
  const words = [...p.positionals, ...p.paths];
  const bad =
    unreadable('pull', words.slice(0, 1), PLACE) ?? unreadable('pull', words.slice(1), ANY);
  if (bad) return bad;
  const head = facts.head();
  if (!head.known) return deny(NO_ANSWER);
  const branch = head.branch;
  if (!branch) return ask(DETACHED);
  const flag = has(p, 'rebase') ? (last(p, 'rebase')?.text ?? 'true').toLowerCase() : null;
  if (flag === 'i' || flag === 'interactive')
    return deny(`git pull --rebase=interactive ${TERMINAL}.`);
  const set = setting(facts, `branch.${branch}.rebase`) ?? setting(facts, 'pull.rebase');
  const configured = set !== null && !/^(false|no|off|0)$/i.test(set);
  const rebases = flag ? !/^(false|no|off|0)$/.test(flag) : !has(p, 'no-rebase') && configured;
  const info = facts.branch(branch);
  const own = ownSource(words, branch, info, facts);
  const colon = words.slice(1).some((word) => word.text.includes(':'));
  if (locked(ctx, branch)) {
    const forward =
      has(p, 'ff-only') && !has(p, 'ff', 'no-ff', 'squash', 'rebase', 'set-upstream') && !colon;
    if (forward && own && (has(p, 'no-rebase') || !configured)) return run();
    return deny(
      `git pull would merge or rebase into protected branch "${branch}". Only a fast-forward from its own upstream is allowed there: git pull --ff-only${configured ? ' --no-rebase' : ''}.`,
      { protected: branch },
    );
  }
  const found = [upstreamChange(p, ctx, branch)];
  if (words.length > 1)
    found.push(...fetchSpecs('pull', words.slice(1), words[0].text, has(p, 'force'), ctx));
  if (rebases && !own)
    found.push(
      ask(`git pull --rebase would rewrite the commits of "${branch}" on top of another branch.`),
    );
  const stashes = isTrue(setting(facts, rebases ? 'rebase.autostash' : 'merge.autostash'));
  if (!has(p, 'no-autostash') && (has(p, 'autostash') || stashes))
    found.push(ask(`git pull with autostash sets uncommitted changes aside, ${SHARED}.`));
  if (has(p, 'no-verify'))
    found.push(ask("git pull --no-verify skips the repository's merge hooks."));
  return strictest([...found, run()]);
}

// True when `source` names the upstream of the branch, or its same-named branch on a remote.
export function isUpstream(source, branch, info, facts) {
  if (/^@\{u(pstream)?\}$/i.test(source)) return Boolean(info.upstream);
  if (info.upstream) return source === info.upstream || `refs/remotes/${source}` === info.upstream;
  return facts.remotes().some((remote) => source === `${remote}/${branch}`);
}
