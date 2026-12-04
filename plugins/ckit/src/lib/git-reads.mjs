// Which git calls only read. The session guard lets these pass in every mode; anything else is
// a write, which "readonly" refuses and "working-branches" hands to its rules.
import { positionalsOf } from './shell-args.mjs';

const GIT_READ_ONLY = new Set([
  'status',
  'blame',
  'annotate',
  'shortlog',
  'describe',
  'ls-files',
  'ls-tree',
  'ls-remote',
  'cat-file',
  'rev-parse',
  'rev-list',
  'name-rev',
  'merge-base',
  'show-ref',
  'show-branch',
  'for-each-ref',
  'diff-files',
  'diff-index',
  'diff-tree',
  'range-diff',
  'cherry',
  'count-objects',
  'check-ignore',
  'check-attr',
  'check-mailmap',
  'check-ref-format',
  'var',
  'version',
  'help',
  'verify-commit',
  'verify-tag',
  'verify-pack',
  'show-index',
  'get-tar-commit-id',
  'request-pull',
  'fast-export',
  'patch-id',
  'column',
  'stripspace',
  'merge-tree',
]);
const BRANCH_WRITE = [
  '--delete',
  '--move',
  '--copy',
  '--force',
  '--set-upstream-to',
  '--set-upstream',
  '--unset-upstream',
  '--edit-description',
  '--track',
  '--no-track',
  '--create-reflog',
  '--recurse-submodules',
];
// With a name after it, `git branch` creates that branch unless one of these makes it a listing.
const BRANCH_LIST = [
  '--list',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--show-current',
];
const TAG_WRITE = [
  '--annotate',
  '--sign',
  '--no-sign',
  '--local-user',
  '--force',
  '--delete',
  '--message',
  '--file',
  '--edit',
  '--cleanup',
  '--trailer',
  '--create-reflog',
];
// The same for `git tag`: `--sort` or `--format` alone leave a name to be created.
const TAG_LIST = [
  '--list',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--verify',
];
const CONFIG_WRITE = [
  '-l',
  '--list',
  '-e',
  '--edit',
  '--add',
  '--unset',
  '--unset-all',
  '--replace-all',
  '--rename-section',
  '--remove-section',
];

// True when `arg` gives `option` in a way git's option parser takes: in full, shortened
// (`--del` for `--delete`), with `=value`, or as one letter of a bundle (`-qd` for `-d`).
function named(arg, option) {
  const name = arg.split('=')[0];
  if (option.startsWith('--'))
    return name.length > 2 && name.startsWith('--') && option.startsWith(name);
  return /^-[A-Za-z]/.test(name) && name.includes(option[1]);
}

export function gitVerdict(sub, args) {
  const has = (...options) =>
    args.some((arg) => options.some((option) => arg === option || arg.startsWith(`${option}=`)));
  // Unlike `has`, also true for a shortened option and for a letter inside a bundle.
  const gives = (...options) => args.some((arg) => options.some((option) => named(arg, option)));
  const positional = args.filter((arg) => !arg.startsWith('-'));
  const allowIf = (condition) => (condition ? 'allow' : 'deny');
  switch (sub) {
    case 'log':
    case 'show':
    case 'diff':
    case 'whatchanged':
      return allowIf(!gives('--output'));
    case 'grep':
      return allowIf(
        !args.some((arg) => /^-[a-zA-Z]*O/.test(arg)) && !gives('--open-files-in-pager'),
      );
    case 'fsck':
      return allowIf(!gives('--lost-found'));
    case 'hash-object':
      return allowIf(!args.some((arg) => /^-[a-zA-Z]*w/.test(arg)));
    case 'interpret-trailers':
      return allowIf(!gives('-i', '--in-place'));
    case 'symbolic-ref':
      return allowIf(positional.length <= 1 && !gives('-d', '--delete'));
    case 'replace':
      return allowIf(!args.length || has('-l', '--list'));
    case 'apply':
      return allowIf(has('--check', '--stat', '--numstat', '--summary') && !gives('--apply'));
    case 'format-patch':
      return allowIf(has('--stdout'));
    case 'archive':
      return allowIf(!gives('--remote', '-o', '--output'));
    case 'merge-file':
      return allowIf(has('-p', '--stdout'));
    case 'bundle':
      return allowIf(['list-heads', 'verify'].includes(positional[0]));
    case 'branch':
      return branchVerdict(args);
    case 'tag':
      return tagVerdict(args);
    case 'remote':
      return allowIf(
        !positional.length ||
          ['show', 'get-url'].includes(positional[0]) ||
          (positional[0] === 'prune' && has('-n', '--dry-run')),
      );
    case 'config':
      return configVerdict(args);
    case 'stash':
      // The subcommand comes first: `git stash -- list` stashes the path `list`.
      return allowIf(['list', 'show'].includes(args[0]));
    case 'worktree':
      return allowIf(
        positional[0] === 'list' || (positional[0] === 'prune' && has('-n', '--dry-run')),
      );
    case 'reflog':
      return allowIf(!['expire', 'delete', 'drop'].includes(positional[0]));
    case 'notes': {
      const rest = positionalsOf(args, new Set(['--ref']));
      return allowIf(
        !rest.length ||
          ['list', 'show', 'get-ref'].includes(rest[0]) ||
          (rest[0] === 'prune' && has('-n', '--dry-run')),
      );
    }
    case 'submodule':
      return allowIf(!positional.length || ['status', 'summary'].includes(positional[0]));
    case 'sparse-checkout':
      return allowIf(positional[0] === 'list');
    case 'bisect':
      return allowIf(['log', 'terms'].includes(positional[0]));
    case 'rerere':
      return allowIf(['status', 'diff', 'remaining'].includes(positional[0]));
    case 'fetch':
      return 'ask';
    default:
      return allowIf(GIT_READ_ONLY.has(sub));
  }
}

function branchVerdict(args) {
  const writes = args.some(
    (arg) =>
      (/^-[a-zA-Z]+$/.test(arg) && /[dDmMcCfut]/.test(arg.slice(1))) ||
      BRANCH_WRITE.some((option) => named(arg, option)),
  );
  if (writes) return 'deny';
  const listing = args.some(
    (arg) =>
      /^-[a-zA-Z]*l[a-zA-Z]*$/.test(arg) ||
      BRANCH_LIST.some((option) => arg === option || arg.startsWith(`${option}=`)),
  );
  return !args.some((arg) => !arg.startsWith('-')) || listing ? 'allow' : 'deny';
}

function tagVerdict(args) {
  const writes = args.some(
    (arg) =>
      (/^-[a-zA-Z]+$/.test(arg) && /[asufdmFe]/.test(arg.slice(1))) ||
      TAG_WRITE.some((option) => named(arg, option)),
  );
  if (writes) return 'deny';
  const listing = args.some(
    (arg) =>
      /^-n\d*$/.test(arg) ||
      /^-[a-zA-Z]*[lv][a-zA-Z]*$/.test(arg) ||
      TAG_LIST.some((option) => arg === option || arg.startsWith(`${option}=`)),
  );
  return !args.some((arg) => !arg.startsWith('-')) || listing ? 'allow' : 'deny';
}

// Reads only; `--list` is refused because it can print stored credentials.
function configVerdict(args) {
  if (args.some((arg) => CONFIG_WRITE.some((option) => named(arg, option)))) return 'deny';
  const positional = positionalsOf(
    args,
    new Set(['-f', '--file', '--blob', '--type', '--default', '--comment', '--value', '--url']),
  );
  if (['list', 'edit', 'set', 'unset', 'rename-section', 'remove-section'].includes(positional[0]))
    return 'deny';
  if (
    positional[0] === 'get' ||
    args.some((arg) => /^--get(-all|-regexp|-urlmatch|-color|-colorbool)?$/.test(arg))
  )
    return 'allow';
  return positional.length === 1 ? 'allow' : 'deny';
}
