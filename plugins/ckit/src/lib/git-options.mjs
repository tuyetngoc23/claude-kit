// How the git commands the guard lets through spell their options. Only options from this table,
// written in full, are read: git takes abbreviations too, and an unknown option may change a form.

const words = (text) => text.split(/\s+/).filter(Boolean);

// flags · options that take a value · options whose value comes only as `=value` · short letters
// as `letter:long`. A short letter without a long form of its own is listed under its letter.
function spec(flags, valued = '', optional = '', letters = '') {
  const long = new Map();
  for (const name of words(flags)) long.set(name, 0);
  for (const name of words(valued)) long.set(name, 1);
  for (const name of words(optional)) long.set(name, '?');
  return { long, letters: new Map(words(letters).map((pair) => pair.split(':'))) };
}

const SPECS = {
  add: spec(
    'all no-all ignore-removal no-ignore-removal update force interactive patch edit intent-to-add refresh ignore-errors ignore-missing no-warn-embedded-repo renormalize pathspec-file-nul dry-run verbose sparse',
    'chmod pathspec-from-file',
    '',
    'A:all u:update f:force i:interactive p:patch e:edit N:intent-to-add n:dry-run v:verbose',
  ),
  commit: spec(
    'all patch interactive reset-author short branch porcelain long null signoff no-signoff verify no-verify allow-empty allow-empty-message edit no-edit amend no-post-rewrite include only pathspec-file-nul verbose quiet dry-run status no-status no-gpg-sign',
    'reuse-message reedit-message fixup squash file author date message template trailer cleanup pathspec-from-file',
    'untracked-files gpg-sign',
    'a:all p:patch C:reuse-message c:reedit-message F:file m:message t:template s:signoff n:no-verify e:edit i:include o:only u:untracked-files v:verbose q:quiet z:null S:gpg-sign',
  ),
  push: spec(
    'all branches mirror prune tags follow-tags no-follow-tags delete force no-force-with-lease force-if-includes no-force-if-includes set-upstream dry-run porcelain quiet verbose progress no-progress atomic no-atomic no-recurse-submodules verify no-verify no-signed thin no-thin ipv4 ipv6',
    'push-option repo receive-pack exec recurse-submodules',
    'force-with-lease signed',
    'n:dry-run d:delete f:force u:set-upstream q:quiet v:verbose o:push-option 4:ipv4 6:ipv6',
  ),
  pull: spec(
    'quiet verbose progress no-progress no-recurse-submodules commit no-commit edit no-edit ff-only ff no-ff no-gpg-sign no-log signoff no-signoff stat no-stat squash no-squash verify no-verify verify-signatures no-verify-signatures summary no-summary autostash no-autostash allow-unrelated-histories no-rebase all append unshallow update-shallow force keep no-tags tags prune no-prune dry-run set-upstream ipv4 ipv6 show-forced-updates no-show-forced-updates',
    'cleanup strategy strategy-option depth deepen shallow-since shallow-exclude jobs upload-pack refmap negotiation-tip server-option',
    'recurse-submodules gpg-sign log rebase',
    'q:quiet v:verbose e:edit n:no-stat s:strategy X:strategy-option S:gpg-sign r:rebase a:append f:force k:keep t:tags p:prune j:jobs o:server-option 4:ipv4 6:ipv6',
  ),
  fetch: spec(
    'all append atomic unshallow update-shallow negotiate-only dry-run write-fetch-head no-write-fetch-head force keep multiple auto-maintenance no-auto-maintenance auto-gc no-auto-gc write-commit-graph no-write-commit-graph prefetch prune prune-tags no-prune no-tags tags no-recurse-submodules set-upstream update-head-ok quiet verbose progress no-progress show-forced-updates no-show-forced-updates ipv4 ipv6 stdin refetch porcelain',
    'depth deepen shallow-since shallow-exclude negotiation-tip refmap jobs submodule-prefix recurse-submodules-default upload-pack server-option filter',
    'recurse-submodules',
    'a:append f:force k:keep p:prune P:prune-tags n:no-tags t:tags u:update-head-ok q:quiet v:verbose j:jobs o:server-option 4:ipv4 6:ipv6',
  ),
  merge: spec(
    'commit no-commit edit no-edit ff no-ff ff-only no-gpg-sign no-log signoff no-signoff stat no-stat squash no-squash verify no-verify verify-signatures no-verify-signatures summary no-summary quiet verbose progress no-progress autostash no-autostash allow-unrelated-histories rerere-autoupdate no-rerere-autoupdate overwrite-ignore no-overwrite-ignore abort quit continue',
    'cleanup strategy strategy-option message file into-name',
    'gpg-sign log',
    'e:edit n:no-stat s:strategy X:strategy-option S:gpg-sign q:quiet v:verbose m:message F:file',
  ),
  rebase: spec(
    'keep-base continue abort quit skip edit-todo show-current-patch apply merge no-keep-empty keep-empty reapply-cherry-picks no-reapply-cherry-picks allow-empty-message rerere-autoupdate no-rerere-autoupdate no-gpg-sign quiet verbose stat no-stat no-verify verify committer-date-is-author-date ignore-date reset-author-date signoff interactive root autosquash no-autosquash autostash no-autostash reschedule-failed-exec no-reschedule-failed-exec update-refs no-update-refs fork-point no-fork-point ignore-whitespace force-rebase no-ff',
    'onto strategy strategy-option exec whitespace empty',
    'gpg-sign rebase-merges',
    'i:interactive x:exec s:strategy X:strategy-option q:quiet v:verbose n:no-stat f:force-rebase r:rebase-merges m:merge S:gpg-sign',
  ),
  'cherry-pick': spec(
    'edit no-edit no-commit signoff rerere-autoupdate no-rerere-autoupdate no-gpg-sign continue skip quit abort ff allow-empty allow-empty-message keep-redundant-commits x r',
    'cleanup mainline strategy strategy-option empty',
    'gpg-sign',
    'e:edit x:x r:r n:no-commit s:signoff m:mainline X:strategy-option S:gpg-sign',
  ),
  revert: spec(
    'edit no-edit no-commit signoff rerere-autoupdate no-rerere-autoupdate no-gpg-sign continue skip quit abort reference',
    'cleanup mainline strategy strategy-option',
    'gpg-sign',
    'e:edit n:no-commit s:signoff m:mainline X:strategy-option S:gpg-sign',
  ),
  am: spec(
    'signoff keep keep-non-patch keep-cr no-keep-cr scissors no-scissors message-id no-message-id quiet utf8 no-utf8 3way no-3way rerere-autoupdate no-rerere-autoupdate ignore-space-change ignore-whitespace reject interactive verify no-verify committer-date-is-author-date ignore-date skip continue resolved abort quit allow-empty no-gpg-sign',
    'quoted-cr empty whitespace directory exclude include patch-format resolvemsg p C',
    'show-current-patch gpg-sign',
    's:signoff k:keep c:scissors m:message-id q:quiet u:utf8 3:3way i:interactive n:no-verify r:resolved S:gpg-sign p:p C:C',
  ),
  reset: spec(
    'soft mixed hard merge keep quiet no-quiet refresh no-refresh patch intent-to-add pathspec-file-nul no-recurse-submodules',
    'pathspec-from-file',
    'recurse-submodules',
    'q:quiet p:patch N:intent-to-add',
  ),
  restore: spec(
    'patch worktree staged quiet progress no-progress ours theirs merge ignore-unmerged ignore-skip-worktree-bits recurse-submodules no-recurse-submodules overlay no-overlay pathspec-file-nul',
    'source conflict pathspec-from-file',
    '',
    's:source p:patch W:worktree S:staged q:quiet m:merge',
  ),
  checkout: spec(
    'quiet progress no-progress force ours theirs no-track guess no-guess detach ignore-skip-worktree-bits merge patch ignore-other-worktrees overwrite-ignore no-overwrite-ignore recurse-submodules no-recurse-submodules overlay no-overlay pathspec-file-nul l',
    'b B orphan conflict pathspec-from-file',
    'track',
    'q:quiet f:force b:b B:B l:l t:track d:detach m:merge p:patch',
  ),
  switch: spec(
    'detach guess no-guess force discard-changes merge quiet progress no-progress no-track ignore-other-worktrees recurse-submodules no-recurse-submodules',
    'create force-create orphan conflict',
    'track',
    'c:create C:force-create d:detach f:force m:merge q:quiet t:track',
  ),
  branch: spec(
    'delete D create-reflog force move M copy C no-color ignore-case omit-empty no-column remotes all verbose quiet no-abbrev no-track recurse-submodules unset-upstream edit-description',
    'set-upstream-to sort format',
    'color column abbrev track',
    'd:delete D:D m:move M:M c:copy C:C f:force a:all r:remotes v:verbose q:quiet i:ignore-case t:track u:set-upstream-to',
  ),
  tag: spec(
    'annotate sign no-sign force delete verify edit no-edit create-reflog ignore-case omit-empty no-column',
    'local-user message file cleanup trailer sort format',
    'column color',
    'a:annotate s:sign u:local-user f:force d:delete v:verify m:message F:file e:edit i:ignore-case',
  ),
  stash: spec(
    'patch staged keep-index no-keep-index include-untracked no-include-untracked all quiet pathspec-file-nul index',
    'message pathspec-from-file',
    '',
    'p:patch S:staged k:keep-index u:include-untracked a:all q:quiet m:message',
  ),
  clean: spec(
    'force interactive dry-run quiet d x X',
    'exclude',
    '',
    'd:d f:force i:interactive n:dry-run q:quiet e:exclude x:x X:X',
  ),
  rm: spec(
    'force dry-run cached ignore-unmatch sparse quiet pathspec-file-nul r',
    'pathspec-from-file',
    '',
    'f:force n:dry-run r:r q:quiet',
  ),
  mv: spec('force dry-run verbose sparse k', '', '', 'f:force k:k n:dry-run v:verbose'),
  apply: spec(
    'stat numstat summary check index cached intent-to-add 3way reverse reject unidiff-zero apply no-add allow-binary-replacement binary ignore-space-change ignore-whitespace inaccurate-eof verbose quiet recount unsafe-paths allow-empty z',
    'build-fake-ancestor exclude include whitespace directory p C',
    '',
    '3:3way R:reverse z:z v:verbose q:quiet N:intent-to-add p:p C:C',
  ),
  worktree: spec(
    'force detach checkout no-checkout lock quiet track no-track guess-remote no-guess-remote orphan dry-run verbose porcelain',
    'b B reason expire',
    '',
    'f:force d:detach b:b B:B q:quiet n:dry-run v:verbose',
  ),
  init: spec(
    'quiet bare',
    'template separate-git-dir object-format ref-format initial-branch',
    'shared',
    'q:quiet b:initial-branch',
  ),
  clone: spec(
    'local no-local no-hardlinks shared dissociate quiet verbose progress no-checkout bare mirror single-branch no-single-branch no-tags tags shallow-submodules no-shallow-submodules remote-submodules sparse also-filter-submodules ipv4 ipv6',
    'reference reference-if-able origin branch upload-pack template config depth shallow-since shallow-exclude separate-git-dir jobs filter server-option',
    'recurse-submodules',
    'l:local s:shared q:quiet v:verbose n:no-checkout o:origin b:branch u:upload-pack c:config j:jobs 4:ipv4 6:ipv6',
  ),
};

export const knowsCommand = (sub) => Object.hasOwn(SPECS, sub);

// `flags`: every option seen, by its long name. `values`: the words given to options that take
// one. `positionals` come before `--`, `paths` after it. `problem` names what could not be read.
export function parseCall(sub, args) {
  const parsed = {
    sub,
    flags: new Set(),
    values: new Map(),
    positionals: [],
    paths: [],
    dashed: false,
    problem: null,
  };
  if (!knowsCommand(sub)) return { ...parsed, problem: `git ${sub} is not a command ckit reads` };
  const { long, letters } = SPECS[sub];
  const fail = (what) => ({ ...parsed, problem: `git ${sub}: ${what}` });
  const put = (name, word = null) => {
    parsed.flags.add(name);
    if (word) parsed.values.set(name, [...(parsed.values.get(name) ?? []), word]);
  };
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const text = word.text;
    if (parsed.dashed) parsed.paths.push(word);
    else if (text === '--') parsed.dashed = true;
    else if (!text.startsWith('-') || text === '-') parsed.positionals.push(word);
    else if (text.startsWith('--')) {
      const cut = text.indexOf('=');
      const name = text.slice(2, cut < 0 ? undefined : cut);
      const arity = long.get(name);
      const inline = cut < 0 ? null : { ...word, text: text.slice(cut + 1) };
      if (arity === undefined)
        return fail(`ckit does not read option --${name} (options must be written out in full)`);
      if (arity === 0 && inline) return fail(`option --${name} takes no value`);
      if (arity === 0 || arity === '?' || inline) put(name, inline);
      else if (i + 1 < args.length) put(name, args[++i]);
      else return fail(`option --${name} has no value`);
    } else {
      // A bundle: a letter that takes a value takes the rest of the word, else the next word.
      for (let j = 1; j < text.length; j++) {
        const name = letters.get(text[j]);
        const arity = name === undefined ? undefined : long.get(name);
        if (arity === undefined) return fail(`ckit does not read option -${text[j]}`);
        if (arity === 0) {
          put(name);
          continue;
        }
        const rest = text.slice(j + 1);
        if (rest || arity === '?') put(name, rest ? { ...word, text: rest } : null);
        else if (i + 1 < args.length) put(name, args[++i]);
        else return fail(`option -${text[j]} has no value`);
        break;
      }
    }
  }
  return parsed;
}
