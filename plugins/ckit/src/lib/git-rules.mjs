// What a git write may do under policy.git "working-branches". The facts about the repository and
// about other sessions come in through `ctx`, so every rule can be tested without a repository.
import path from 'node:path';
import { isTrue, setting } from './git-facts.mjs';
import { knowsCommand, parseCall } from './git-options.mjs';
import {
  DETACHED,
  NO_ANSWER,
  READ,
  REV,
  SHARED,
  SHOWN,
  TERMINAL,
  ask,
  deny,
  has,
  heads,
  last,
  locked,
  othersStage,
  partly,
  paths,
  run,
  shared,
  strictest,
  unreadable,
  unseenPaths,
} from './git-rules-base.mjs';
import { carried, commitChecks, messageChecks } from './git-rules-commit.mjs';
import { fetch, isUpstream, pull, push } from './git-rules-remote.mjs';

const HELP = new Set(['-h', '--help']);
const BRACES = /\{[^{}]*(?:,|\.\.)[^{}]*\}/;
// Option values that are text, a file or a commit for git to read; no rule depends on them.
const FREE_VALUES = new Set(
  'message file author date trailer template reason exclude include directory cleanup local-user gpg-sign pathspec-from-file resolvemsg fixup squash reuse-message reedit-message source onto strategy strategy-option mainline depth jobs chmod whitespace conflict untracked-files'.split(
    ' ',
  ),
);
const NEW_BRANCH =
  'Create a working branch in a command of its own (git switch -c <name>) and work there.';

// ctx: `facts` (git-facts.mjs), `isProtected(name)`, `prefix` (the command's directory below the
// top) and the session view of git-gate.mjs: `foreign()`, `others()`, `mixed()`, `othersStage()`.
export function judgeGitWrite({ sub, args }, ctx) {
  if (args.length === 1 && !args[0].dynamic && HELP.has(args[0].text)) return READ;
  if (!knowsCommand(sub))
    return deny(`git ${sub} is not among the git commands that Claude may run here.`);
  const parsed = parseCall(sub, args);
  if (parsed.problem) return deny(`${parsed.problem}.`);
  const spread = [...parsed.values.values()]
    .flat()
    .filter((word) => !word.quoted)
    .concat(parsed.positionals)
    .find((word) => BRACES.test(word.text));
  if (spread)
    return deny(
      `git ${sub}: the shell expands "${spread.text}" into several words, which ckit cannot read. Write the words out.`,
    );
  for (const [name, values] of parsed.values)
    if (!FREE_VALUES.has(name) && values.some((word) => word.dynamic))
      return deny(
        `git ${sub} gets the value of --${name} from a variable or a command, so ckit cannot read it.`,
      );
  const local = { prefix: '', ...ctx, notes: { listing: false } };
  const verdict = RULES[sub](parsed, local);
  // An unanswered question about branches makes the verdict a guess; a file listing asks instead.
  if (ctx.facts.timedOut && verdict.tier !== 'deny' && !local.notes.listing) return deny(NO_ANSWER);
  return verdict;
}

function add(p, ctx) {
  for (const flag of ['interactive', 'patch', 'edit'])
    if (has(p, flag)) return deny(`git add --${flag} ${TERMINAL}.`);
  if (has(p, 'dry-run')) return READ;
  const words = [...p.positionals, ...p.paths];
  const found = [unseenPaths(p, words)];
  if (has(p, 'force'))
    found.push(ask('git add --force also stages files that .gitignore keeps out.'));
  const tracked = has(p, 'update');
  if (words.length || tracked || has(p, 'all')) {
    const dirty = () => paths(ctx.facts.status([], tracked ? 'no' : 'all'));
    found.push(shared(ctx, 'git add', dirty, words), partly(ctx, 'git add', dirty, words));
  }
  return strictest([...found, run()]);
}

function commit(p, ctx) {
  const { facts } = ctx;
  for (const flag of ['patch', 'interactive'])
    if (has(p, flag)) return deny(`git commit --${flag} ${TERMINAL}.`);
  if (has(p, 'dry-run', 'short', 'porcelain', 'long')) return READ;
  const head = facts.head();
  if (!head.known) return deny(NO_ANSWER);
  const busy = facts.operation();
  // During a rebase HEAD is detached; the commit lands on the branch that is being rebased.
  const branch = busy.rebase ? busy.rebaseBranch : head.branch;
  // The first commit of a new local repository has no other branch to go to.
  if (locked(ctx, branch) && !(facts.unborn() && !facts.remotes().length))
    return deny(`git commit would add a commit to protected branch "${branch}". ${NEW_BRANCH}`, {
      protected: branch,
    });
  const words = [...p.positionals, ...p.paths];
  // What the commit says, whose address it shows and what its change holds.
  const extra = commitChecks(p, ctx, busy);
  const found = [unseenPaths(p, words), extra.deny];
  if (!branch) found.push(ask(DETACHED));
  if (has(p, 'amend') && !busy.rebase && facts.pushed('HEAD'))
    found.push(
      ask(
        'git commit --amend would rewrite a commit that is already on a remote, which then takes a force push.',
      ),
    );
  if (has(p, 'no-verify'))
    found.push(ask("git commit --no-verify skips the repository's commit hooks."));
  // A commit that concludes a merge or a pick takes the whole index by design.
  if (!busy.rebase && !busy.merge && !busy.pick && !busy.revert) {
    const dirty = () => paths(facts.status([], 'no'));
    const staged = () => facts.changedNames(['--cached']);
    const all = has(p, 'all') ? 'git commit --all' : null;
    if (all) found.push(shared(ctx, all, dirty), partly(ctx, all, dirty));
    else if (words.length)
      found.push(shared(ctx, 'git commit', dirty, words), partly(ctx, 'git commit', dirty, words));
    if (!all && (!words.length || has(p, 'include'))) {
      found.push(shared(ctx, 'git commit', staged), othersStage(ctx, staged));
      found.push(partly(ctx, 'git commit', staged, [], { index: true }));
    }
  }
  return carried(strictest([...found, run()]), extra.ask);
}

function merge(p, ctx) {
  const { facts } = ctx;
  if (has(p, 'abort', 'quit')) return run();
  const head = facts.head();
  if (!head.known) return deny(NO_ANSWER);
  const branch = head.branch;
  const words = [...p.positionals, ...p.paths];
  const bad = unreadable(
    'merge',
    words.filter((word) => word.text !== '-'),
    REV,
  );
  if (bad) return bad;
  if (locked(ctx, branch)) {
    const info = facts.branch(branch);
    const forward = has(p, 'ff-only') && !has(p, 'ff', 'no-ff', 'squash', 'continue');
    if (forward && words.length === 1 && isUpstream(words[0].text, branch, info, facts))
      return run();
    return deny(
      `git merge would change protected branch "${branch}". Only a fast-forward from its own upstream is allowed there: git merge --ff-only @{u}.`,
      { protected: branch },
    );
  }
  if (has(p, 'continue')) return run();
  const found = [messageChecks(p, ctx)];
  if (!branch) found.push(ask(DETACHED));
  if (!has(p, 'no-autostash') && (has(p, 'autostash') || isTrue(setting(facts, 'merge.autostash'))))
    found.push(ask(`git merge with autostash sets uncommitted changes aside, ${SHARED}.`));
  if (has(p, 'no-verify'))
    found.push(ask("git merge --no-verify skips the repository's merge hooks."));
  return strictest([...found, run()]);
}

function rebase(p, ctx) {
  const { facts } = ctx;
  if (has(p, 'show-current-patch')) return READ;
  for (const flag of ['interactive', 'edit-todo'])
    if (has(p, flag)) return deny(`git rebase --${flag} ${TERMINAL}.`);
  if (has(p, 'exec'))
    return deny('git rebase --exec runs a command of its own after every commit.');
  if (has(p, 'abort', 'quit')) return run();
  if (has(p, 'continue', 'skip')) {
    const going = facts.operation().rebaseBranch;
    return locked(ctx, going)
      ? deny(`This rebase rewrites protected branch "${going}".`, { protected: going })
      : run();
  }
  if (
    !has(p, 'no-update-refs') &&
    (has(p, 'update-refs') || isTrue(setting(facts, 'rebase.updaterefs')))
  )
    return deny(
      'git rebase with update-refs also moves every other branch that points into the rebased commits. Add --no-update-refs.',
    );
  const words = [...p.positionals, ...p.paths];
  const bad = unreadable('rebase', words, REV);
  if (bad) return bad;
  // git checks the named branch out before it rebases it.
  const named = has(p, 'root') ? words[0] : words[1];
  const head = facts.head();
  if (!head.known) return deny(NO_ANSWER);
  const target = named ? heads(named.text) : head.branch;
  if (locked(ctx, target))
    return deny(`git rebase would rewrite protected branch "${target}".`, { protected: target });
  return ask(
    `git rebase rewrites the commits of ${target ? `"${target}"` : 'the detached HEAD'}; if they are on a remote already, that takes a force push.`,
    named ? { taint: 'branch' } : {},
  );
}

// cherry-pick, revert and am: each adds commits to the branch that is checked out.
function replay(p, ctx) {
  const { facts } = ctx;
  if (has(p, 'show-current-patch')) return READ;
  if (has(p, 'interactive')) return deny(`git ${p.sub} --interactive ${TERMINAL}.`);
  if (has(p, 'abort', 'quit')) return run();
  const head = facts.head();
  if (!head.known) return deny(NO_ANSWER);
  if (locked(ctx, head.branch))
    return deny(
      `git ${p.sub} would add commits to protected branch "${head.branch}". ${NEW_BRANCH}`,
      {
        protected: head.branch,
      },
    );
  if (has(p, 'continue', 'skip', 'resolved')) return run();
  const words = [...p.positionals, ...p.paths];
  if (p.sub === 'am')
    return strictest([unseenPaths(p, words), head.branch ? null : ask(DETACHED), run()]);
  return unreadable(p.sub, words, REV) ?? (head.branch ? run() : ask(DETACHED));
}

function reset(p, ctx) {
  const { facts } = ctx;
  if (has(p, 'patch')) return deny(`git reset --patch ${TERMINAL}.`);
  const mode = ['soft', 'hard', 'merge', 'keep'].find((flag) => has(p, flag));
  const [first, ...more] = p.positionals;
  // Which commit the branch would move to; null when only the index changes.
  let target = null;
  if (mode) target = first ?? { text: 'HEAD', dynamic: false };
  else if (first && !more.length && !p.paths.length && !has(p, 'pathspec-from-file')) {
    if (first.dynamic) return unreadable('reset', [first]);
    // `git reset X --` names a commit; without the dashes X is one unless it is only a path.
    if (p.dashed || (REV.test(first.text) && facts.isCommit(first.text))) target = first;
  }
  if (!target) return run();
  const bad = unreadable('reset', [target], REV);
  if (bad) return bad;
  const stays = target.text === 'HEAD' || target.text === '@';
  if (stays && (!mode || mode === 'soft')) return run();
  const head = facts.head();
  if (!head.known) return deny(NO_ANSWER);
  if (!stays && locked(ctx, head.branch))
    return deny(`git reset would move protected branch "${head.branch}" to another commit.`, {
      protected: head.branch,
    });
  const loses = mode && mode !== 'soft' ? ` and discards uncommitted changes, ${SHARED}` : '';
  return ask(
    stays
      ? `git reset --${mode} discards uncommitted changes in the working tree, ${SHARED}.`
      : `git reset would move ${head.branch ? `"${head.branch}"` : 'the detached HEAD'} to another commit${loses}.`,
  );
}

function restore(p) {
  if (has(p, 'patch')) return deny(`git restore --patch ${TERMINAL}.`);
  if (has(p, 'staged') && !has(p, 'worktree')) return run();
  return ask(`git restore overwrites files in the working tree, ${SHARED}.`);
}

// True when `start` is the remote-tracking branch that carries the same name on a remote.
function sameNamed(start, name, facts) {
  if (!start) return false;
  const short = start.startsWith('refs/remotes/') ? start.slice('refs/remotes/'.length) : start;
  return (
    facts.remotes().some((remote) => short === `${remote}/${name}`) && facts.kind(short).remote
  );
}

const createsLocked = (sub, name) =>
  `git ${sub} would create a branch with the protected name "${name}". Such a branch may only be created from the remote branch of the same name, as in git switch -c ${name} origin/${name}.`;

// `git checkout` restores files when its words are paths, and switches when they name a commit.
function restoresPaths(p, making, facts) {
  const [first, ...more] = p.positionals;
  if (p.paths.length || has(p, 'pathspec-from-file', 'ours', 'theirs')) return true;
  if (making || !first) return false;
  if (more.length) return true;
  if (p.dashed || first.dynamic || first.text === '-') return false;
  // A word that is also a file makes git stop with "ambiguous"; reading it as a path costs a prompt.
  return !REV.test(first.text) || facts.exists(first.text);
}

function switching(p, ctx, { create, reset: moves, pathForms }) {
  const { facts } = ctx;
  const sub = p.sub;
  if (has(p, 'patch')) return deny(`git ${sub} --patch ${TERMINAL}.`);
  const orphan = last(p, 'orphan');
  const created = last(p, create) ?? orphan;
  const moved = last(p, moves);
  const making = Boolean(created || moved || has(p, 'detach'));
  if (pathForms && restoresPaths(p, making, facts))
    return ask(`git checkout of paths overwrites files in the working tree, ${SHARED}.`);
  if (has(p, 'ignore-other-worktrees'))
    return deny(
      `git ${sub} --ignore-other-worktrees opens a branch that another work tree has open.`,
    );
  const [first] = p.positionals;
  const bad =
    unreadable(sub, [created, moved]) ??
    unreadable(sub, first && first.text !== '-' ? [first] : [], REV);
  if (bad) return bad;
  const found = [];
  const fresh = created ?? moved;
  if (fresh) {
    const name = fresh.text;
    const info = facts.branch(name);
    const resets = Boolean(moved) && info.exists;
    if (locked(ctx, name)) {
      if (resets)
        return deny(`git ${sub} would move protected branch "${name}" to another commit.`, {
          protected: name,
        });
      if (orphan || !sameNamed(first?.text, name, facts))
        return deny(createsLocked(sub, name), { protected: name });
    } else if (resets) {
      if (info.worktree && info.worktree !== facts.location().top)
        return deny(
          `Branch "${name}" is open in ${info.worktree}; git does not move such a branch.`,
        );
      found.push(ask(`git ${sub} would move existing branch "${name}" to another commit.`));
    }
  }
  if (has(p, 'force', 'merge', 'discard-changes'))
    found.push(
      ask(
        `git ${sub} with --force or --merge can discard or rewrite uncommitted changes, ${SHARED}.`,
      ),
    );
  const others = sessionsAtWork(ctx);
  if (others.length) {
    const more = others.length > SHOWN ? ` and ${others.length - SHOWN} more` : '';
    found.push(
      ask(
        `Switching branches would carry along the uncommitted work of ${others.length === 1 ? 'another session' : `${others.length} other sessions`} in this checkout (${others.slice(0, SHOWN).join(', ')}${more}).`,
      ),
    );
  }
  return strictest([...found, run({ taint: 'branch' })]);
}

// The other sessions whose recorded files hold uncommitted changes right now. A session whose
// work is committed is not in the way; when git cannot list the changes, every one counts.
function sessionsAtWork(ctx) {
  const peers = ctx.others();
  if (!peers.length) return [];
  const listed = ctx.facts.status([], 'all');
  if (!listed) {
    ctx.notes.listing = true;
    return peers.map((peer) => peer.name);
  }
  const dirty = new Set(listed.map((entry) => entry.path));
  return peers
    .filter((peer) => peer.files.some((file) => dirty.has(file)))
    .map((peer) => peer.name);
}

const checkout = (p, ctx) => switching(p, ctx, { create: 'b', reset: 'B', pathForms: true });
const switchTo = (p, ctx) =>
  switching(p, ctx, { create: 'create', reset: 'force-create', pathForms: false });

function branch(p, ctx) {
  const { facts } = ctx;
  if (has(p, 'edit-description')) return deny(`git branch --edit-description ${TERMINAL}.`);
  const words = [...p.positionals, ...p.paths];
  const forced = has(p, 'force', 'D', 'M', 'C');
  const top = () => facts.location().top;
  const elsewhere = (name) => {
    const { worktree } = facts.branch(name);
    return worktree && worktree !== top() ? worktree : '';
  };
  if (has(p, 'delete', 'D')) {
    const bad = unreadable('branch', words);
    if (bad) return bad;
    if (has(p, 'remotes'))
      return words.some((word) => /(^|\/)HEAD$/.test(word.text))
        ? deny("This deletes the record of the remote's default branch, which ckit protects by.")
        : ask(
            'git branch -d -r deletes remote-tracking branches; the next fetch brings them back.',
          );
    for (const { text } of words) {
      if (locked(ctx, text))
        return deny(`git branch would delete protected branch "${text}".`, { protected: text });
      if (facts.branch(text).worktree)
        return deny(`Branch "${text}" is open in ${facts.branch(text).worktree}.`);
    }
    return forced
      ? ask('git branch -D deletes a branch even when its commits are merged nowhere.')
      : run();
  }
  if (has(p, 'move', 'M', 'copy', 'C')) {
    const bad = unreadable('branch', words);
    if (bad) return bad;
    const renames = has(p, 'move', 'M');
    const head = facts.head();
    if (words.length < 2 && !head.known) return deny(NO_ANSWER);
    const from = words.length > 1 ? words[0].text : head.branch;
    const to = words.at(-1)?.text;
    if (!to) return run();
    if (locked(ctx, to)) return deny(createsLocked('branch', to), { protected: to });
    if (renames && locked(ctx, from))
      return deny(`git branch would rename protected branch "${from}".`, { protected: from });
    if (renames && from && elsewhere(from))
      return deny(`Branch "${from}" is open in ${elsewhere(from)}.`);
    const found = forced
      ? [ask(`git branch -${renames ? 'M' : 'C'} overwrites branch "${to}" if it exists.`)]
      : [];
    return strictest([...found, run(renames && from === head.branch ? { taint: 'branch' } : {})]);
  }
  if (has(p, 'set-upstream-to', 'unset-upstream')) {
    const bad = unreadable('branch', [...words, last(p, 'set-upstream-to')], REV);
    if (bad) return bad;
    const head = facts.head();
    if (!words.length && !head.known) return deny(NO_ANSWER);
    const name = words[0]?.text ?? head.branch;
    if (locked(ctx, name))
      return deny(`git branch would change the upstream of protected branch "${name}".`, {
        protected: name,
      });
    return run({ taint: 'upstream' });
  }
  const [named, start] = words;
  if (!named) return READ;
  const bad = unreadable('branch', [named]) ?? unreadable('branch', [start], REV);
  if (bad) return bad;
  const name = named.text;
  const info = facts.branch(name);
  if (locked(ctx, name)) {
    if (info.exists)
      return deny(`git branch would move protected branch "${name}" to another commit.`, {
        protected: name,
      });
    return sameNamed(start?.text, name, facts)
      ? run()
      : deny(createsLocked('branch', name), { protected: name });
  }
  if (!info.exists || !forced) return run();
  if (info.worktree)
    return deny(`Branch "${name}" is open in ${info.worktree}; git does not move such a branch.`);
  return ask(`git branch --force would move existing branch "${name}" to another commit.`);
}

function tag(p, ctx) {
  if (has(p, 'verify')) return READ;
  const words = [...p.positionals, ...p.paths];
  if (!words.length) return READ;
  const removes = has(p, 'delete');
  const bad =
    unreadable('tag', removes ? words : words.slice(0, 1)) ??
    (removes ? null : unreadable('tag', words.slice(1), REV));
  if (bad) return bad;
  if (removes) return run();
  const name = words[0].text;
  // A tag called like a branch makes that name mean two things to every later git command.
  if (locked(ctx, name))
    return deny(`git tag would create a tag with the name of protected branch "${name}".`, {
      protected: name,
    });
  const moved = has(p, 'force') ? ask('git tag --force moves a tag that exists already.') : null;
  return strictest([messageChecks(p, ctx), moved, run()]);
}

const STASH_ASKED = {
  push: `git stash takes uncommitted changes out of the working tree, ${SHARED}.`,
  save: `git stash takes uncommitted changes out of the working tree, ${SHARED}.`,
  drop: 'git stash drop deletes stashed changes for good.',
  clear: 'git stash clear deletes every stash for good.',
  create: 'git stash create and store are low-level forms that ckit does not follow.',
  store: 'git stash create and store are low-level forms that ckit does not follow.',
};

function stash(p, ctx) {
  const [first, second] = p.positionals;
  const action = first ? first.text : 'push';
  if (has(p, 'patch')) return deny(`git stash --patch ${TERMINAL}.`);
  if (has(p, 'all'))
    return deny(
      'git stash --all also takes ignored files, such as installed packages, out of the working tree.',
    );
  if (first?.dynamic) return unreadable('stash', [first]);
  if (action === 'pop' || action === 'apply') return run();
  if (action === 'branch') {
    const bad = unreadable('stash', [second]);
    if (bad) return bad;
    if (locked(ctx, second?.text))
      return deny(createsLocked('stash branch', second.text), { protected: second.text });
    return ask('git stash branch switches to a new branch and applies the stash there.', {
      taint: 'branch',
    });
  }
  return Object.hasOwn(STASH_ASKED, action)
    ? ask(STASH_ASKED[action])
    : deny(`git stash ${action} is not a stash action that ckit reads.`);
}

function clean(p) {
  if (has(p, 'dry-run')) return READ;
  if (has(p, 'interactive')) return deny(`git clean --interactive ${TERMINAL}.`);
  if (has(p, 'x', 'X'))
    return deny(
      'git clean -x deletes ignored files as well, such as installed packages and local settings.',
    );
  return ask('git clean deletes untracked files for good, those of other sessions included.');
}

const FORCED_PATHS = {
  rm: 'deletes files even when they hold changes that are committed nowhere',
  mv: 'overwrites the file at the destination',
};

function removeOrMove(p, ctx) {
  if (has(p, 'dry-run')) return READ;
  const words = [...p.positionals, ...p.paths];
  const found = [unseenPaths(p, words)];
  if (has(p, 'force')) found.push(ask(`git ${p.sub} --force ${FORCED_PATHS[p.sub]}.`));
  found.push(shared(ctx, `git ${p.sub}`, () => ctx.foreign(), words));
  return strictest([...found, run()]);
}

function apply(p) {
  for (const flag of ['unsafe-paths', 'build-fake-ancestor'])
    if (has(p, flag)) return deny(`git apply --${flag} writes outside the working tree.`);
  return strictest([unseenPaths(p, [...p.positionals, ...p.paths]), run()]);
}

const WORKTREE_ASKED = new Set(['remove', 'move', 'prune', 'lock', 'unlock', 'repair']);

function worktree(p, ctx) {
  const { facts } = ctx;
  const [action, place, start] = p.positionals;
  if (!action || action.dynamic || (action.text !== 'add' && !WORKTREE_ASKED.has(action.text)))
    return deny(`git worktree ${action?.text ?? ''} is not a work tree action that ckit reads.`);
  if (action.text !== 'add')
    return ask(`git worktree ${action.text} changes or removes a work tree that may hold work.`);
  if (!place) return run();
  const created = last(p, 'b');
  const moved = last(p, 'B');
  const bad = unreadable('worktree', [created, moved]) ?? unreadable('worktree', [start], REV);
  if (bad) return bad;
  const found = [];
  if (place.dynamic)
    found.push(ask('git worktree add gets its path from a variable or a command.'));
  if (has(p, 'force'))
    found.push(ask('git worktree add --force opens a branch that another work tree has open.'));
  let fresh = created?.text ?? null;
  if (moved && facts.branch(moved.text).exists) {
    if (locked(ctx, moved.text))
      return deny(
        `git worktree add would move protected branch "${moved.text}" to another commit.`,
        {
          protected: moved.text,
        },
      );
    found.push(
      ask(`git worktree add -B would move existing branch "${moved.text}" to another commit.`),
    );
  } else if (moved) fresh = moved.text;
  // Without a branch or commit, git names a new branch after the last part of the path.
  else if (!fresh && !start && !has(p, 'detach') && !place.dynamic) {
    const implied = path.basename(place.text);
    if (!facts.branch(implied).exists) fresh = implied;
  }
  if (locked(ctx, fresh) && (has(p, 'orphan') || !sameNamed(start?.text, fresh, facts)))
    return deny(`${createsLocked('worktree add', fresh)} Pass -b <name> to choose another name.`, {
      protected: fresh,
    });
  return strictest([...found, run({ taint: 'repository' })]);
}

function init(p, ctx) {
  for (const flag of ['template', 'separate-git-dir'])
    if (has(p, flag))
      return deny(`git init --${flag} brings in files that git then runs or trusts.`);
  const bad = unreadable('init', [last(p, 'initial-branch')]);
  if (bad) return bad;
  const found = [unseenPaths(p, p.positionals)];
  if (ctx.facts.location().gitDir)
    found.push(
      ask('git init inside a repository creates a nested repository or sets this one up again.'),
    );
  return strictest([...found, run({ taint: 'repository' })]);
}

function clone(p) {
  for (const flag of ['template', 'config', 'upload-pack', 'separate-git-dir'])
    if (has(p, flag))
      return deny(`git clone --${flag} brings in settings or programs that git then runs.`);
  return strictest([unseenPaths(p, [...p.positionals, ...p.paths]), run({ taint: 'repository' })]);
}

const RULES = {
  add,
  commit,
  push,
  pull,
  fetch,
  merge,
  rebase,
  'cherry-pick': replay,
  revert: replay,
  am: replay,
  reset,
  restore,
  checkout,
  switch: switchTo,
  branch,
  tag,
  stash,
  clean,
  rm: removeOrMove,
  mv: removeOrMove,
  apply,
  worktree,
  init,
  clone,
};
