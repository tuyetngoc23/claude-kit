import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseShell } from './shell.mjs';
import { gitMode, loadConfig } from './config.mjs';
import { consentVerdict } from './consent.mjs';
import {
  DEPENDENCY_REASON,
  DEPENDENCY_VERBS,
  detectInstall,
  feedsDownload,
  isQuery,
} from './install-rules.mjs';
import { onDisk, ROOT, toRepoPath } from './manifest.mjs';
import { canonical, packageDirOf } from './root.mjs';
import { gitVerdict } from './git-reads.mjs';
import { dropOptions, optionValue, plainTool, positionalWords } from './shell-args.mjs';

const GIT_WORD = /\bgit(\.exe)?\b/i;
const ASSIGNMENT = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/;
// Variables that decide which repository, settings and programs a git command works with.
const GIT_ENV = /^(GIT_\w+|HOME|XDG_CONFIG_HOME|PATH)$/i;
const MAX_COMMAND_LENGTH = 10_000;
const MAX_NESTING = 6;
const RANK = { ask: 1, deny: 2 };
const PROTECTED_DIRS = new Set([
  'node_modules',
  '.angular',
  '.vite',
  '.next',
  'dist',
  'storybook-static',
  '.git',
  '.claude',
]);
const VITEST_WITH_VALUE = new Set([
  '-c',
  '--config',
  '-r',
  '--root',
  '--dir',
  '--reporter',
  '--outputFile',
  '--project',
  '-t',
  '--testNamePattern',
  '--environment',
  '--pool',
  '--shard',
  '--maxWorkers',
  '--minWorkers',
  '--testTimeout',
  '--hookTimeout',
  '--retry',
  '--bail',
  '--mode',
  '--exclude',
]);
const VITEST_ONCE = new Set(['run', 'related', 'list', 'init', 'bench']);
const VITEST_WATCH = new Set(['watch', 'dev']);
const WRITE_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>', '<>', '>&']);
const RESERVED = new Set([
  '!',
  '{',
  '}',
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'while',
  'until',
  'esac',
]);
const HEADERS = new Set(['for', 'select', 'case', 'function']);
const GIT_WRITE_VERBS = new Set([
  'commit',
  'push',
  'pull',
  'fetch',
  'add',
  'rm',
  'mv',
  'reset',
  'restore',
  'checkout',
  'switch',
  'clean',
  'merge',
  'rebase',
  'cherry-pick',
  'revert',
  'am',
  'apply',
  'stash',
  'tag',
  'branch',
  'worktree',
  'config',
  'gc',
  'prune',
  'update-ref',
]);
const GIT_GLOBAL_WITH_VALUE = new Set([
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--attr-source',
]);
const GIT_GLOBAL_FLAG =
  /^(-p|--paginate|-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--no-optional-locks|--no-advice|--bare|--(literal|glob|noglob|icase)-pathspecs|--list-cmds=.*)$/;
const GIT_INFO = new Set([
  '-v',
  '--version',
  '-h',
  '--help',
  '--html-path',
  '--man-path',
  '--info-path',
  '--exec-path',
]);
const SAFE_GIT_CONFIG =
  /^(color\.[\w.-]+|core\.quotepath|core\.pager=(cat|less)|log\.[\w.-]+|diff\.(renames|noprefix|algorithm|context|relative|colormoved|mnemonicprefix)|grep\.[\w.-]+|advice\.[\w.-]+|pager\.[\w.-]+=(false|cat|less))(=.*)?$/i;
const PNPM_GLOBAL_WITH_VALUE = new Set([
  '--filter',
  '-F',
  '-C',
  '--dir',
  '--reporter',
  '--loglevel',
  '--store-dir',
  '--modules-dir',
]);
const NPX_WITH_VALUE = new Set(['-p', '--package', '--cache', '--userconfig', '--registry']);
const NODE_WITH_VALUE = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--env-file',
  '--input-type',
  '--inspect-port',
]);
const PRETTIER_WITH_VALUE = new Set([
  '--config',
  '--ignore-path',
  '--plugin',
  '--parser',
  '--log-level',
  '--cache-location',
  '--cache-strategy',
  '--stdin-filepath',
  '--config-precedence',
  '--end-of-line',
  '--print-width',
  '--tab-width',
  '--trailing-comma',
  '--arrow-parens',
  '--prose-wrap',
  '--quote-props',
  '--html-whitespace-sensitivity',
  '--embedded-language-formatting',
  '--object-wrap',
  '--cursor-offset',
  '--range-start',
  '--range-end',
]);
const ESLINT_WITH_VALUE = new Set([
  '-c',
  '--config',
  '--ext',
  '--ignore-path',
  '--ignore-pattern',
  '--rulesdir',
  '-f',
  '--format',
  '-o',
  '--output-file',
  '--max-warnings',
  '--parser',
  '--parser-options',
  '--plugin',
  '--rule',
  '--env',
  '--global',
  '--resolve-plugins-relative-to',
  '--cache-location',
  '--fix-type',
]);
const PS_WITH_VALUE = new Set([
  '-filter',
  '-include',
  '-exclude',
  '-value',
  '-encoding',
  '-itemtype',
  '-name',
  '-credential',
  '-stream',
  '-inputobject',
  '-width',
]);

const packageScriptsCache = new Map();
let kitConfigCache;
let protectedCache;

// `git` is the policy for git writes: 'readonly' (deny), 'working-branches' (`gitRules` judges
// each one; without it they are denied) or 'allow'. `aliases` looks up an alias of the shell.
export function evaluateCommand(
  command,
  {
    cwd = ROOT,
    manifest = new Set(),
    dialect = 'bash',
    git = defaultGitPolicy(),
    gitRules = null,
    aliases = null,
  } = {},
) {
  const state = {
    cwd,
    manifest,
    dialect,
    git,
    gitRules,
    aliases,
    nesting: 0,
    decision: null,
    reason: '',
    writes: new Set(),
    installs: [],
    consent: false,
    final: false,
    unparsed: false,
    piped: false,
    fed: false,
    found: false,
    // Where a git command may run: every directory the line has been in, the ones an `&&` chain
    // after a cd narrows that to, and why the directory is unknown once it is.
    places: [cwd],
    chain: null,
    moves: 0,
    lost: null,
    // What is set for git: for the rest of the line, and for the command being read.
    env: [],
    scoped: [],
    unsure: null,
    expanding: new Set(),
  };
  if (typeof command === 'string' && command.trim()) {
    if (command.length > MAX_COMMAND_LENGTH) {
      state.unparsed = true;
      if (gitGuarded(state) && GIT_WORD.test(command))
        setDecision(
          state,
          'deny',
          'Command is too long to verify; split it into smaller commands.',
        );
    } else inspectSource(command, state, dialect);
  }
  return {
    decision: state.decision,
    reason: state.reason,
    writes: [...state.writes],
    installs: state.installs,
    consent: state.consent,
    final: state.final,
    unparsed: state.unparsed,
  };
}

function inspectSource(source, state, dialect = 'bash') {
  if (state.nesting > MAX_NESTING) {
    state.unparsed = true;
    if (gitGuarded(state) && GIT_WORD.test(source))
      setDecision(state, 'deny', 'Command nesting is too deep to verify.');
    return;
  }
  let commands;
  try {
    commands = parseShell(source, { dialect });
  } catch (error) {
    state.unparsed = true;
    if (gitGuarded(state) && GIT_WORD.test(source))
      setDecision(
        state,
        'deny',
        state.git === 'working-branches'
          ? `Could not parse the command (${error.message}), and it names git: ckit has to read such a command before it runs. Write it more simply.`
          : `Could not parse the command (${error.message}); rewrite it without git write operations.`,
      );
    return;
  }
  const saved = { cwd: state.cwd, piped: state.piped, chain: state.chain, moves: state.moves };
  // True while a download is flowing down the pipeline towards the next command.
  let carried = false;
  state.nesting++;
  for (const cmd of commands) {
    trackRedirects(cmd, state);
    state.piped = carried;
    runWords(cmd.argv, cmd, state);
    carried = feedsDownload(cmd, carried);
    settleChain(cmd, state);
  }
  state.nesting--;
  state.piped = saved.piped;
  if (state.nesting > 0) {
    state.cwd = saved.cwd;
    // An inner source runs in this shell (eval) or in one of its own: once it changed directory,
    // the line may be in any directory seen so far.
    state.chain = state.moves === saved.moves ? saved.chain : null;
  }
}

function runWords(words, cmd, state) {
  let i = 0;
  while (
    i < words.length &&
    (ASSIGNMENT.test(words[i].text) || (!words[i].quoted && RESERVED.has(words[i].text)))
  )
    i++;
  const set = assignments(words.slice(0, i));
  const head = words[i];
  // Assignments without a command stay in the shell; before a command they hold for it alone.
  if (!head) {
    state.env.push(...set);
    return;
  }
  const outer = state.scoped;
  if (set.length) state.scoped = [...outer, ...set];
  runProgram(head, words.slice(i + 1), cmd, state);
  state.scoped = outer;
}

function runProgram(head, args, cmd, state) {
  if (head.dynamic) {
    const variable = /^\$env:(\w+)/i.exec(head.text)?.[1];
    if (variable && GIT_ENV.test(variable))
      state.env.push({ name: variable, value: null, dynamic: true });
    if (gitGuarded(state) && args.some((word) => GIT_WRITE_VERBS.has(word.text)))
      setDecision(state, 'deny', gitMessage('program name built from a variable', state));
    return;
  }
  if (expandAlias(head, args, cmd, state)) return;
  // zsh puts the path of the program in place of `=name`.
  const program = plainTool(
    head.text
      .replace(/^=(?=\w)/, '')
      .split(/[\\/]/)
      .pop()
      .toLowerCase()
      .replace(/\.(exe|cmd|bat|com|ps1)$/, ''),
  );
  // `function name { body`: the body's first command is in this same list of words.
  if (program === 'function') return runWords(args.slice(1), cmd, state);
  if (HEADERS.has(program)) return;
  const install = detectInstall(program, args, { piped: state.piped, fed: state.fed });
  if (install) state.installs.push({ ...install, cwd: state.cwd });
  HANDLERS[program]?.(args, cmd, state);
}

// The Bash tool's shell puts an alias in place before it runs anything: `gp` is `git push` there.
function expandAlias(head, args, cmd, state) {
  if (!state.aliases || state.dialect !== 'bash' || head.quoted) return false;
  const name = head.text;
  const value = state.expanding.has(name) ? null : state.aliases(name);
  if (!value) return false;
  let parts;
  try {
    parts = parseShell(value);
  } catch (error) {
    state.unparsed = true;
    if (gitGuarded(state) && GIT_WORD.test(value))
      setDecision(
        state,
        'deny',
        `Could not read the shell alias "${name}" (${error.message}), and it names git. Write the command out instead.`,
      );
    return true;
  }
  const last = parts.findLastIndex((part) => !part.nested);
  if (last < 0) return false;
  state.expanding.add(name);
  for (const [index, part] of parts.entries()) {
    trackRedirects(part, state);
    // The words after the alias go to the last command of its text.
    if (index === last) runWords([...part.argv, ...args], cmd, state);
    else {
      runWords(part.argv, part, state);
      settleChain(part, state);
    }
  }
  state.expanding.delete(name);
  return true;
}

// The assignments among `words` that matter to git. `bare` also takes a lone name (`export X`),
// whose value is then unknown.
function assignments(words, bare = false) {
  const found = [];
  for (const word of words) {
    const match = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?(?:\+?=(.*))?$/s.exec(word.text);
    if (!match || !GIT_ENV.test(match[1])) continue;
    if (match[2] !== undefined)
      found.push({ name: match[1], value: match[2], dynamic: word.dynamic });
    else if (bare) found.push({ name: match[1], value: null, dynamic: true });
  }
  return found;
}

// `export GIT_DIR=x`, and `export GIT_DIR` after a plain assignment, hold for the rest of the line.
function keepAssignments(args, cmd, state) {
  state.env.push(...assignments(args, true));
}

// An `&&` chain ends at the first command of its own source that is joined in another way.
function settleChain(cmd, state) {
  if (!cmd.nested && cmd.op !== '&&' && state.chain?.level === state.nesting) state.chain = null;
}

const HANDLERS = {
  git: (args, cmd, state) => checkGit(args, state),
  cd: changeDirectory,
  pushd: changeDirectory,
  chdir: changeDirectory,
  'set-location': changeDirectory,
  sl: changeDirectory,
  'push-location': changeDirectory,
  popd: loseDirectory,
  'pop-location': loseDirectory,
  export: keepAssignments,
  declare: keepAssignments,
  typeset: keepAssignments,
  readonly: keepAssignments,
  local: keepAssignments,
  env: envWrapper,
  sudo: wrapper(
    [
      '-u',
      '-g',
      '-h',
      '-p',
      '-C',
      '-D',
      '-r',
      '-t',
      '-U',
      '-T',
      '--user',
      '--group',
      '--host',
      '--prompt',
      '--chdir',
      '--role',
      '--type',
      '--other-user',
    ],
    { unsure: 'sudo' },
  ),
  doas: wrapper(['-u', '-C'], { unsure: 'doas' }),
  command: wrapper([], { queries: ['-v', '-V'] }),
  builtin: wrapper(),
  exec: wrapper(['-a']),
  nohup: wrapper(),
  noglob: wrapper(),
  nocorrect: wrapper(),
  time: wrapper(['-f', '-o', '--format', '--output']),
  '-': wrapper(),
  coproc: wrapper(),
  repeat: wrapper([], { positionalsBeforeCommand: 1 }),
  '[[': conditionBlock,
  arch: archWrapper,
  caffeinate: wrapper(['-t', '-w']),
  'sandbox-exec': wrapper(['-f', '-n', '-p', '-D']),
  script: scriptWrapper,
  taskpolicy: wrapper(['-d', '-g', '-c', '-t', '-l', '-p']),
  xcrun: wrapper(['-sdk', '--sdk', '-toolchain', '--toolchain'], {
    queries: ['-f', '-find', '--find'],
  }),
  nice: wrapper(['-n', '--adjustment']),
  ionice: wrapper(['-c', '-n', '--class', '--classdata']),
  timeout: wrapper(['-s', '-k', '--signal', '--kill-after'], { positionalsBeforeCommand: 1 }),
  stdbuf: wrapper(['-i', '-o', '-e', '--input', '--output', '--error']),
  xargs: wrapper(
    [
      '-a',
      '-d',
      '-E',
      '-I',
      '-J',
      '-L',
      '-n',
      '-P',
      '-R',
      '-S',
      '-s',
      '--arg-file',
      '--delimiter',
      '--eof',
      '--replace',
      '--max-lines',
      '--max-args',
      '--max-procs',
      '--max-chars',
      '--process-slot-var',
    ],
    { feeds: true },
  ),
  corepack: (args, cmd, state) => runWords(args, cmd, state),
  npx: packageRunner,
  pnpx: packageRunner,
  pnx: packageRunner,
  bunx: packageRunner,
  bash: shell,
  sh: shell,
  zsh: shell,
  dash: shell,
  ksh: shell,
  eval: (args, cmd, state) => inspectSource(args.map((word) => word.text).join(' '), state),
  find: findCommand,
  pnpm: pnpmCommand,
  pn: pnpmCommand,
  npm: npmCommand,
  yarn: yarnCommand,
  node: nodeCommand,
  ckit: ckitCommand,
  bun: bunCommand,
  ng: ngCommand,
  vitest: vitestCommand,
  vite: viteCommand,
  next: nextCommand,
  storybook: storybookCommand,
  'build-storybook': (args, cmd, state) => storybookBuild(args, state),
  'start-storybook': (args, cmd, state) => askServer('Storybook', state),
  prettier: prettierCommand,
  eslint: eslintCommand,
  rm: removeCommand,
  rmdir: removeCommand,
  unlink: removeCommand,
  shred: removeCommand,
  trash: (args, cmd, state) => removeTargets(positionalWords(args, new Set()), 'trash', state),
  'remove-item': (args, cmd, state) => removeTargets(psTargets(args), 'Remove-Item', state),
  ri: (args, cmd, state) => removeTargets(psTargets(args), 'Remove-Item', state),
  del: (args, cmd, state) => removeTargets(psTargets(args), 'del', state),
  erase: (args, cmd, state) => removeTargets(psTargets(args), 'erase', state),
  rd: (args, cmd, state) => removeTargets(psTargets(args), 'rd', state),
  mv: (args, cmd, state) => copyOrMove(args, state, true),
  cp: (args, cmd, state) => copyOrMove(args, state, false),
  touch: writeTargets(['-A', '-d', '-t', '-r', '--date', '--reference']),
  tee: writeTargets([]),
  truncate: writeTargets(['-s', '--size', '-r', '--reference']),
  sed: sedCommand,
  'set-content': (args, cmd, state) => psTargets(args).forEach((word) => trackWrite(word, state)),
  'add-content': (args, cmd, state) => psTargets(args).forEach((word) => trackWrite(word, state)),
  'out-file': (args, cmd, state) => psTargets(args).forEach((word) => trackWrite(word, state)),
  'new-item': (args, cmd, state) => psTargets(args).forEach((word) => trackWrite(word, state)),
  'clear-content': (args, cmd, state) => psTargets(args).forEach((word) => trackWrite(word, state)),
};

function checkGit(args, state) {
  if (!gitGuarded(state)) return;
  const dirs = [];
  let unsure = state.unsure;
  let i = 0;
  while (i < args.length && args[i].text.startsWith('-')) {
    const { text, dynamic } = args[i];
    if (dynamic)
      return setDecision(state, 'deny', gitMessage('option built from a variable', state));
    if (GIT_INFO.has(text)) return;
    if (text === '-c') {
      const setting = args[i + 1]?.text ?? '';
      if (!SAFE_GIT_CONFIG.test(setting))
        return setDecision(
          state,
          'deny',
          gitMessage(`-c ${setting} can change what git runs`, state),
        );
      i += 2;
    } else if (GIT_GLOBAL_WITH_VALUE.has(text)) {
      if (text === '-C') dirs.push(args[i + 1]);
      else if (text !== '--attr-source') unsure ??= `option ${text}`;
      i += 2;
    } else if (
      /^--(git-dir|work-tree|namespace|super-prefix|attr-source)=/.test(text) ||
      GIT_GLOBAL_FLAG.test(text)
    ) {
      if (/^--(git-dir|work-tree|namespace|super-prefix)=|^--bare$/.test(text))
        unsure ??= `option ${text.split('=')[0]}`;
      i++;
    } else return setDecision(state, 'deny', gitMessage(`option ${text} is not allowed`, state));
  }
  const sub = args[i];
  if (!sub) return;
  if (sub.dynamic)
    return setDecision(state, 'deny', gitMessage('subcommand built from a variable', state));
  const rest = args.slice(i + 1);
  const verdict = gitVerdict(
    sub.text,
    rest.map((word) => word.text),
  );
  if (verdict === 'allow') return;
  if (state.git === 'working-branches') return rulesVerdict(sub.text, rest, dirs, unsure, state);
  if (verdict === 'ask')
    setDecision(state, 'ask', `git ${sub.text} updates remote-tracking refs; confirm first.`);
  else setDecision(state, 'deny', gitMessage(`git ${sub.text}`));
}

// policy.git "working-branches": the rules for a git write live outside this module and come in
// as `gitRules`. Without them a write is refused as it is under "readonly".
function rulesVerdict(sub, rest, dirs, unsure, state) {
  if (!state.gitRules) return setDecision(state, 'deny', gitMessage(`git ${sub}`));
  const unread = dirs.some((word) => !word || word.dynamic);
  const verdict = state.gitRules({
    sub,
    args: rest,
    dirs: dirs.filter(Boolean).map((word) => (word.quoted ? word.text : expandHome(word.text))),
    cwds: state.chain?.dirs ?? state.places,
    lost: state.lost,
    unsure: unsure ?? (unread ? 'git -C with a directory built from a variable' : null),
    fed: state.fed || state.found,
    env: [...state.env, ...state.scoped],
  });
  if (verdict.decision === 'allow') return;
  // Some permission modes cannot ask anybody; `consent` makes the prompt a refusal there.
  if (verdict.decision === 'ask') state.consent = true;
  setDecision(state, verdict.decision, verdict.reason);
}

// Under "working-branches" such a refusal is about a command ckit cannot read, not about git
// being closed; the read-only wording stays as it was.
function gitMessage(detail, state) {
  if (state?.git === 'working-branches')
    return `Blocked (${detail}): ckit judges a git write by what the command line shows, and this one hides or changes what git would do. Write the git command out plainly, without it.`;
  return `Blocked (${detail}): git is read-only for Claude in this repo because parallel sessions share this working tree. Give the user the exact command to run instead (policy.git "allow" in the ckit config or CLAUDE_KIT_GIT_POLICY=allow lifts this).`;
}

// `feeds`: the wrapper appends arguments of its own (xargs), so the command is not all on show.
// `unsure`: under the wrapper git may work with another user's settings (sudo).
function wrapper(
  optionsWithValue = [],
  { queries = [], positionalsBeforeCommand = 0, feeds = false, unsure = null } = {},
) {
  const withValue = new Set(optionsWithValue);
  return (args, cmd, state) => {
    let i = 0;
    while (i < args.length) {
      const text = args[i].text;
      if (text === '--') {
        i++;
        break;
      }
      if (queries.includes(text)) return;
      if (!text.startsWith('-') || text === '-') break;
      i += withValue.has(text) ? 2 : 1;
    }
    const outer = { fed: state.fed, unsure: state.unsure };
    state.fed ||= feeds;
    state.unsure ??= unsure;
    runWords(args.slice(i + positionalsBeforeCommand), cmd, state);
    state.fed = outer.fed;
    state.unsure = outer.unsure;
  };
}

function envWrapper(args, cmd, state) {
  const set = [];
  let unsure = null;
  let i = 0;
  while (i < args.length) {
    const text = args[i].text;
    if (text === '-S' || text === '--split-string')
      return inspectSource(args[i + 1]?.text ?? '', state);
    if (/^(-S|--split-string=)/.test(text))
      return inspectSource(text.replace(/^(-S|--split-string=)/, ''), state);
    if (text === '--') {
      i++;
      break;
    }
    // Another directory, another git or an emptied environment: git may work on something else.
    if (/^(-C|--chdir(=.*)?|-P|-i|--ignore-environment|-)$/.test(text))
      unsure = `env ${text.split('=')[0]}`;
    if (['-u', '--unset', '-C', '--chdir', '-P'].includes(text)) i += 2;
    else if (text.startsWith('-') || /^[A-Za-z_]\w*=/.test(text)) {
      set.push(...assignments([args[i]]));
      i++;
    } else break;
  }
  runChanged(args.slice(i), { set, unsure }, cmd, state);
}

// Runs `words` in an environment that a wrapper changed for them alone.
function runChanged(words, { set, unsure }, cmd, state) {
  const outer = { scoped: state.scoped, unsure: state.unsure };
  if (set.length) state.scoped = [...outer.scoped, ...set];
  state.unsure ??= unsure;
  runWords(words, cmd, state);
  state.scoped = outer.scoped;
  state.unsure = outer.unsure;
}

// macOS: `arch [-arm64 | -arch <name>] [-c] [-d <name>] [-e <name>=<value>] <command>`.
function archWrapper(args, cmd, state) {
  const set = [];
  let unsure = null;
  let i = 0;
  for (; args[i]?.text.startsWith('-'); i++) {
    const { text } = args[i];
    if (text === '-c') unsure = 'arch -c';
    if (text === '-e') set.push(...assignments(args.slice(i + 1, i + 2)));
    if (['-arch', '-d', '-e'].includes(text)) i++;
  }
  runChanged(args.slice(i), { set, unsure }, cmd, state);
}

// `script [options] [<file> [<command>]]` on macOS; on Linux `-c` holds the command, also when
// it comes after the file.
function scriptWrapper(args, cmd, state) {
  let file = false;
  for (let i = 0; i < args.length; i++) {
    const { text } = args[i];
    if (/^(-[a-zA-Z]*c|--command)$/.test(text))
      return inspectSource(args[i + 1]?.text ?? '', state);
    if (text.startsWith('--command=')) return inspectSource(text.slice('--command='.length), state);
    if (text === '-t') i++;
    else if (!/^-./.test(text)) {
      if (file) return runWords(args.slice(i), cmd, state);
      file = true;
    }
  }
}

// zsh runs what follows a condition: `if [[ … ]] { git push }`, `if [[ … ]] git push`.
function conditionBlock(args, cmd, state) {
  const end = args.findIndex((word) => !word.quoted && word.text === ']]');
  if (end >= 0) runWords(args.slice(end + 1), cmd, state);
}

function packageRunner(args, cmd, state) {
  let i = 0;
  while (i < args.length && args[i].text.startsWith('-')) {
    const text = args[i].text;
    if (text === '-c' || text === '--call') return inspectSource(args[i + 1]?.text ?? '', state);
    if (text.startsWith('--call=')) return inspectSource(text.slice('--call='.length), state);
    i += NPX_WITH_VALUE.has(text) ? 2 : 1;
  }
  const bin = args[i];
  if (!bin) return;
  const name = bin.text.replace(/^(@?[^@]+)@.*$/, '$1');
  runWords(
    [{ ...bin, text: name === '@angular/cli' ? 'ng' : name }, ...args.slice(i + 1)],
    cmd,
    state,
  );
}

function shell(args, cmd, state) {
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(text)) return inspectSource(args[i + 1]?.text ?? '', state);
    if (['-o', '+o', '-O', '+O'].includes(text)) i++;
    else if (!text.startsWith('-') && !text.startsWith('+')) return;
  }
  cmd.heredocs.forEach((body) => inspectSource(body, state));
}

function findCommand(args, cmd, state) {
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (['-exec', '-execdir', '-ok', '-okdir'].includes(text)) {
      const sub = [];
      for (i++; i < args.length && args[i].text !== ';' && args[i].text !== '+'; i++)
        sub.push(args[i]);
      // find hands over the files it found, and -execdir runs the command somewhere else.
      const outer = state.found;
      state.found = true;
      runWords(sub, cmd, state);
      state.found = outer;
    } else if (text === '-delete')
      setDecision(state, 'ask', 'find -delete removes files; confirm the targets first.');
  }
}

function pnpmCommand(args, cmd, state) {
  let i = 0;
  while (i < args.length && args[i].text.startsWith('-'))
    i += PNPM_GLOBAL_WITH_VALUE.has(args[i].text) ? 2 : 1;
  const sub = args[i]?.text;
  const rest = args.slice(i + 1);
  if (!sub) return;
  if (DEPENDENCY_VERBS.pnpm.has(sub)) return askDependencies('pnpm', sub, args, state);
  if (sub === 'exec' || sub === 'dlx') return runWords(dropOptions(rest), cmd, state);
  if (sub === 'run' || sub === 'run-script') return runNamedScript(rest, state);
  if (sub === 't') return runScript('test', rest, state);
  if (['test', 'start', 'stop', 'restart'].includes(sub) || scriptsFor(state)[sub] !== undefined)
    runScript(sub, rest, state);
}

function npmCommand(args, cmd, state) {
  let i = 0;
  while (i < args.length && args[i].text.startsWith('-')) i++;
  const sub = args[i]?.text;
  const rest = args.slice(i + 1);
  if (!sub) return;
  if (DEPENDENCY_VERBS.npm.has(sub)) return askDependencies('npm', sub, args, state);
  if (sub === 'exec' || sub === 'x') return runWords(dropOptions(rest), cmd, state);
  if (['run', 'run-script', 'rum', 'urn'].includes(sub)) return runNamedScript(rest, state);
  if (['t', 'tst'].includes(sub)) return runScript('test', rest, state);
  if (['test', 'start', 'stop', 'restart'].includes(sub)) runScript(sub, rest, state);
}

function yarnCommand(args, cmd, state) {
  const sub = args.find((word) => !word.text.startsWith('-'))?.text;
  const rest = args.slice(args.findIndex((word) => word.text === sub) + 1);
  if (!sub && args.some((word) => word.text === '--version' || word.text === '-v')) return;
  if (!sub || DEPENDENCY_VERBS.yarn.has(sub))
    return askDependencies('yarn', sub ?? 'install', args, state);
  if (sub === 'exec' || sub === 'dlx') return runWords(dropOptions(rest), cmd, state);
  if (sub === 'run') return runNamedScript(rest, state);
  if (scriptsFor(state)[sub] !== undefined) runScript(sub, rest, state);
}

function bunCommand(args, cmd, state) {
  let i = 0;
  while (i < args.length && args[i].text.startsWith('-')) i++;
  const sub = args[i]?.text;
  const rest = args.slice(i + 1);
  if (!sub) return;
  if (DEPENDENCY_VERBS.bun.has(sub)) return askDependencies('bun', sub, args, state);
  if (sub === 'x') return packageRunner(rest, cmd, state);
  if (sub === 'run') return runNamedScript(rest, state);
  if (scriptsFor(state)[sub] !== undefined) runScript(sub, rest, state);
}

function askDependencies(family, sub, args, state) {
  if (!isQuery(family, args)) setDecision(state, 'ask', `${family} ${sub} ${DEPENDENCY_REASON}`);
}

function runNamedScript(args, state) {
  const index = args.findIndex((word) => !word.text.startsWith('-'));
  if (index >= 0) runScript(args[index].text, args.slice(index + 1), state);
}

function runScript(name, extraArgs, state) {
  const scripts = scriptsFor(state);
  const extra = extraArgs
    .filter((word, index) => !(index === 0 && word.text === '--'))
    .map((word) => `'${word.text.replace(/'/g, `'\\''`)}'`)
    .join(' ');
  for (const scriptName of [`pre${name}`, name, `post${name}`]) {
    const body = scripts[scriptName];
    if (typeof body === 'string')
      inspectSource(scriptName === name && extra ? `${body} ${extra}` : body, state);
  }
}

export function packageScripts(dir = ROOT) {
  if (!packageScriptsCache.has(dir)) {
    let scripts = {};
    try {
      scripts = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts ?? {};
    } catch {
      scripts = {};
    }
    packageScriptsCache.set(dir, scripts);
  }
  return packageScriptsCache.get(dir);
}

// Scripts come from the package that owns the current directory, so monorepo packages resolve too.
function scriptsFor(state) {
  return packageScripts(packageDirOf(path.resolve(ROOT, expandHome(state.cwd || ROOT))));
}

function kitConfig() {
  if (kitConfigCache === undefined) {
    try {
      kitConfigCache = loadConfig();
    } catch {
      kitConfigCache = {};
    }
  }
  return kitConfigCache;
}

function defaultGitPolicy() {
  return gitMode(kitConfig().policy?.git);
}

function gitGuarded(state) {
  return state.git !== 'allow';
}

function protectedDirs() {
  if (!protectedCache)
    protectedCache = new Set([...PROTECTED_DIRS, ...(kitConfig().policy?.protectedDirs ?? [])]);
  return protectedCache;
}

function nodeCommand(args, cmd, state) {
  let i = 0;
  while (i < args.length && args[i].text.startsWith('-'))
    i += NODE_WITH_VALUE.has(args[i].text) ? 2 : 1;
  const script = args[i];
  if (!script || script.dynamic) return;
  const file = script.text.replace(/\\/g, '/');
  if (/(?:^|\/)(bin\/ckit|ckit\/src\/cli\/main\.mjs)$/.test(file))
    return runWords([{ ...script, text: 'ckit' }, ...args.slice(i + 1)], cmd, state);
  if (/memory-guard\/scripts\/guard\.mjs$/.test(file))
    return guardRunner(args.slice(i + 1), cmd, state);
  const bin =
    /(?:^|\/)node_modules\/\.bin\/([^/]+)$/.exec(file)?.[1] ??
    (/@angular\/cli\/bin\/ng(\.js)?$/.test(file) ? 'ng' : null) ??
    (/prettier\/bin\/prettier\.c?js$/.test(file) ? 'prettier' : null) ??
    (/eslint\/bin\/eslint\.js$/.test(file) ? 'eslint' : null) ??
    (/vitest\/vitest\.mjs$/.test(file) ? 'vitest' : null);
  if (bin) runWords([{ ...script, text: bin }, ...args.slice(i + 1)], cmd, state);
}

// `ckit guard run …` and `ckit serve ensure …` run something else, and some subcommands change
// what is the user's, which `consentVerdict` knows; every other one is left alone here.
function ckitCommand(args, cmd, state) {
  const index = args.findIndex((word) => !word.text.startsWith('-'));
  if (index < 0 || args[index].dynamic) return;
  const [sub, rest] = [args[index].text, args.slice(index + 1)];
  if (sub === 'guard' || sub === 'serve') guardRunner(rest, cmd, state, sub === 'serve');
  const verdict = consentVerdict(sub, rest, { ...state, argv: cmd?.argv });
  if (!verdict) return;
  state.consent = true;
  // `final`: what the command does cannot be undone, so only the user's own answer will do.
  if (verdict.final) state.final = true;
  setDecision(state, verdict.decision, verdict.reason);
}

// `guard run` and `serve ensure` wrap another command; inspect it as if it ran directly.
function guardRunner(args, cmd, state, serving = false) {
  const index = args.findIndex((word) => !word.text.startsWith('-'));
  if (index < 0 || args[index].text !== (serving ? 'ensure' : 'run')) return;
  const outer = state.serving;
  state.serving ||= serving;
  for (let i = index + 1; i < args.length; i++) {
    const text = args[i].text;
    if (text === '--shell') inspectSource(args[++i]?.text ?? '', state);
    else if (/^--(label|reserve|cap|wait|session|idle|idle-file|port)$/.test(text)) i++;
    // The wrapper refuses a command given without `--`; it is judged here all the same.
    else if (text === '--' || !text.startsWith('-')) {
      runWords(args.slice(text === '--' ? i + 1 : i), cmd, state);
      break;
    }
  }
  state.serving = outer;
}

function ngCommand(args, cmd, state) {
  const flags = args.map((word) => word.text);
  const sub = flags.find((flag) => !flag.startsWith('-'));
  const has = (...names) =>
    flags.some((flag) => names.some((name) => flag === name || flag.startsWith(`${name}=`)));
  switch (sub) {
    case 'test':
    case 't': {
      const watchIndex = flags.indexOf('--watch');
      const noWatch =
        flags.includes('--watch=false') ||
        flags.includes('--no-watch') ||
        flags[watchIndex + 1] === 'false';
      if (!noWatch)
        return setDecision(
          state,
          'deny',
          'ng test without --watch=false never exits. Use /ckit:verify-changes --tests.',
        );
      if (!has('--include'))
        setDecision(
          state,
          'ask',
          "This runs the whole test suite, including other sessions' unfinished work. Confirm, or use /ckit:verify-changes --tests.",
        );
      return;
    }
    case 'build':
    case 'b': {
      if (flags.includes('--watch') || flags.includes('--watch=true'))
        return setDecision(state, 'deny', 'ng build --watch never exits.');
      const output = optionValue(args, ['--output-path', '--outputPath']);
      if (!output || isInsideRoot(output, state)) {
        setDecision(
          state,
          'deny',
          'ng build must write outside the repo because dist/ is shared by every session. Use /ckit:verify-changes --build.',
        );
      }
      return;
    }
    case 'serve':
    case 's':
    case 'dev':
      return askServer('Angular', state);
    case 'generate':
    case 'g':
    case 'new':
    case 'n':
    case 'add':
    case 'update':
    case 'e2e':
    case 'deploy':
    case 'extract-i18n':
      return setDecision(state, 'ask', `ng ${sub} changes project files; confirm first.`);
    case 'lint':
    case 'l':
      if (has('--fix')) setDecision(state, 'deny', 'ng lint --fix rewrites files across the repo.');
      return;
    case 'cache':
      if (flags.includes('clean'))
        setDecision(state, 'deny', 'ng cache clean wipes the build cache shared by every session.');
      return;
    case 'config':
      if (flags.filter((flag) => !flag.startsWith('-')).length > 2)
        setDecision(state, 'ask', 'ng config writes angular.json; confirm first.');
  }
}

function vitestCommand(args, cmd, state) {
  const flags = args.map((word) => word.text);
  const sub = flags.find((flag) => !flag.startsWith('-'));
  const watch =
    VITEST_WATCH.has(sub) ||
    flags.some((flag) => ['--watch', '--watch=true', '-w', '--ui'].includes(flag));
  const once =
    VITEST_ONCE.has(sub) ||
    flags.some((flag) => ['--run', '--watch=false', '--no-watch'].includes(flag));
  if (watch || !once)
    return setDecision(
      state,
      'deny',
      'vitest without `run` starts watch mode and never exits. Use `vitest run <files>` or /ckit:verify-changes --tests.',
    );
  const filters = positionalWords(args, VITEST_WITH_VALUE).filter((word) => word.text !== sub);
  if (!filters.length && sub !== 'related' && sub !== 'list')
    setDecision(
      state,
      'ask',
      "This runs the whole test suite, including other sessions' unfinished work. Confirm, or use /ckit:verify-changes --tests.",
    );
}

function viteCommand(args, cmd, state) {
  const flags = args.map((word) => word.text);
  const sub = flags.find((flag) => !flag.startsWith('-'));
  if (sub === 'build') {
    if (flags.includes('--watch') || flags.includes('-w'))
      return setDecision(state, 'deny', 'vite build --watch never exits.');
    const output = optionValue(args, ['--outDir']);
    if (!output || isInsideRoot(output, state))
      setDecision(
        state,
        'ask',
        'vite build writes dist/ which is shared by every session; confirm, or use /ckit:verify-changes --build.',
      );
    return;
  }
  if (!sub || ['dev', 'serve', 'preview'].includes(sub)) askServer('vite', state);
}

function nextCommand(args, cmd, state) {
  const sub = args.map((word) => word.text).find((flag) => !flag.startsWith('-'));
  if (sub === 'build')
    return setDecision(
      state,
      'ask',
      'next build writes .next/ which is shared by every session; confirm, or use /ckit:verify-changes --build.',
    );
  if (!sub || ['dev', 'start'].includes(sub)) askServer('Next.js', state);
}

function storybookCommand(args, cmd, state) {
  const flags = args.map((word) => word.text);
  const sub = flags.find((flag) => !flag.startsWith('-'));
  if (sub === 'build') return storybookBuild(args, state);
  if (!sub || sub === 'dev') return askServer('Storybook', state);
  if (['init', 'add', 'remove', 'upgrade', 'migrate', 'automigrate'].includes(sub))
    setDecision(
      state,
      'ask',
      `storybook ${sub} changes project files and dependencies; confirm first.`,
    );
}

function storybookBuild(args, state) {
  const output = optionValue(args, ['-o', '--output-dir']);
  if (!output || isInsideRoot(output, state))
    setDecision(
      state,
      'ask',
      'storybook build writes storybook-static/ inside the repo; confirm, or pass -o <dir outside the repo>.',
    );
}

// Asked through `ckit serve ensure`, the server is the one its directory already shares.
function askServer(name, state) {
  const how = 'sessions share one server per directory through `ckit serve ensure -- <command>`';
  if (!state.serving) setDecision(state, 'ask', `Starts its own ${name} dev server; ${how}.`);
}

function prettierCommand(args, cmd, state) {
  if (args.some((word) => word.text === '--write' || word.text === '-w')) {
    limitToSessionFiles('prettier --write', positionalWords(args, PRETTIER_WITH_VALUE), state);
  }
}

function eslintCommand(args, cmd, state) {
  const output = optionValue(args, ['-o', '--output-file']);
  if (output) trackWrite({ text: output, dynamic: false }, state);
  if (args.some((word) => word.text === '--fix'))
    limitToSessionFiles('eslint --fix', positionalWords(args, ESLINT_WITH_VALUE), state);
}

function limitToSessionFiles(what, targets, state) {
  const rejected = targets.filter(
    (word) =>
      word.dynamic ||
      /[*?[\]{}]/.test(word.text) ||
      !state.manifest.has(toRepoPath(word.text, { cwd: state.cwd })),
  );
  if (!targets.length || rejected.length) {
    const allowed = [...state.manifest].slice(0, 5).join(', ') || 'none yet';
    const listed = rejected.map((word) => word.text).join(' ') || '(no explicit files)';
    setDecision(
      state,
      'deny',
      `${what} may only touch files this session already changed (${allowed}). Rejected: ${listed}.`,
    );
  }
}

function removeCommand(args, cmd, state) {
  removeTargets(positionalWords(args, new Set()), 'rm', state);
}

function removeTargets(targets, program, state) {
  for (const word of targets) {
    if (word.dynamic) continue;
    const typed = path.resolve(state.cwd, expandHome(word.text));
    const wildcard = /[*?]/.test(word.text);
    // As typed and as the disk has it: on macOS `/tmp` is `/private/tmp`, and `.GIT` is `.git`.
    const places = [typed, onDisk(typed)];
    // With a slash at the end, the rm of macOS removes the folder a link leads to.
    if (/[\\/]$/.test(word.text)) places.push(canonical(typed));
    const hit = places.some(
      (place) => isProtected(place) || (wildcard && isAncestorOrSelf(path.dirname(place), ROOT)),
    );
    if (hit) {
      return setDecision(
        state,
        'deny',
        `${program} ${word.text} would break every session sharing this repo.`,
      );
    }
    trackWrite(word, state);
  }
}

function copyOrMove(args, state, isMove) {
  let targetDir = null;
  const operands = [];
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (text === '-t' || text === '--target-directory') targetDir = args[++i];
    else if (text.startsWith('--target-directory='))
      targetDir = { ...args[i], text: text.slice('--target-directory='.length) };
    else if (text === '-S' || text === '--suffix') i++;
    else if (!text.startsWith('-') || text === '-') operands.push(args[i]);
  }
  let sources = operands;
  let destinations;
  if (targetDir) destinations = operands.map((word) => joinWord(targetDir, word));
  else {
    if (operands.length < 2) return;
    const dest = operands[operands.length - 1];
    sources = operands.slice(0, -1);
    const destIsDir = !dest.dynamic && isDirectory(path.resolve(state.cwd, dest.text));
    destinations = destIsDir ? sources.map((word) => joinWord(dest, word)) : [dest];
  }
  // Emptying the Trash is a click away, so a move there counts as a removal.
  if (isMove && destinations.some((word) => isInTrash(word, state)))
    return removeTargets(sources, 'mv', state);
  if (isMove) sources.forEach((word) => trackWrite(word, state));
  destinations.forEach((word) => trackWrite(word, state));
}

function sedCommand(args, cmd, state) {
  const inPlace = args.some(({ text }) => /^(--in-place|-[a-zA-Z]*[iI])/.test(text));
  if (!inPlace) return;
  let scriptSeen = false;
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    // The sed of macOS takes the suffix as a word of its own: `-i ''`, `-I .bak`.
    if (/^-[a-zA-Z]*[iI]$/.test(text) && /^(\.[\w~-]+)?$/.test(args[i + 1]?.text ?? 'x')) i++;
    else if (['-e', '--expression', '-f', '--file'].includes(text)) {
      scriptSeen = true;
      i++;
    } else if (text.startsWith('--expression=') || text.startsWith('--file=')) scriptSeen = true;
    else if (text === '-l' || text === '--line-length') i++;
    else if (!text.startsWith('-') || text === '-') {
      if (scriptSeen) trackWrite(args[i], state);
      scriptSeen = true;
    }
  }
}

function writeTargets(optionsWithValue) {
  const withValue = new Set(optionsWithValue);
  return (args, cmd, state) =>
    positionalWords(args, withValue).forEach((word) => trackWrite(word, state));
}

function changeDirectory(args, cmd, state) {
  const targets = positionalWords(args, new Set());
  const target = targets[0];
  if (!target) state.cwd = os.homedir();
  else if (!target.dynamic && target.text !== '-')
    state.cwd = path.resolve(state.cwd, expandHome(target.text));
  trackDirectory(targets, cmd, state);
}

// Where a git command further down the line may run. After `cd x && …` that is x; after
// `cd x; …` it is x or the directory before, because the line goes on when the cd fails.
function trackDirectory(targets, cmd, state) {
  const [target] = targets;
  state.moves++;
  if (targets.length > 1 || (target && !isPlainPath(target))) {
    state.lost ??= `cd ${targets.map((word) => word.text).join(' ')}`;
    return;
  }
  const from = state.chain?.dirs ?? state.places;
  const to = unique(
    from.map((dir) => (target ? path.resolve(dir, expandHome(target.text)) : os.homedir())),
  );
  state.places = unique([...state.places, ...to]);
  if (cmd.op === '&&' && !cmd.nested) state.chain = { dirs: to, level: state.nesting };
  // A cd inside `$(…)` ends with the substitution: it widens a chain instead of replacing it.
  else if (cmd.nested && state.chain)
    state.chain = { ...state.chain, dirs: unique([...state.chain.dirs, ...to]) };
}

function loseDirectory(args, cmd, state) {
  state.moves++;
  state.lost ??= 'popd';
}

// A directory written out in full: no variable, no `cd -`, no `~user`, nothing the shell expands.
const isPlainPath = (word) =>
  !word.dynamic &&
  word.text !== '-' &&
  !(word.quoted ? word.text.startsWith('~') : /^~[^/\\]|[*?[\]{}]/.test(word.text));

const unique = (list) => [...new Set(list)];

function trackRedirects(cmd, state) {
  for (const { op, target } of cmd.redirects) {
    if (!WRITE_REDIRECTS.has(op)) continue;
    if (op === '>&' && /^(\d+|-)$/.test(target.text)) continue;
    if (/^(\/dev\/null|nul|\$null)$/i.test(target.text)) continue;
    trackWrite(target, state);
  }
}

function trackWrite(word, state) {
  if (word.dynamic || /[*?[\]]/.test(word.text)) return;
  const rel = toRepoPath(expandHome(word.text), { cwd: state.cwd });
  if (rel) state.writes.add(rel);
}

function psTargets(args) {
  const targets = [];
  for (let i = 0; i < args.length; i++) {
    const name = args[i].text.toLowerCase();
    if (/^-(path|literalpath|filepath|destination)$/.test(name)) {
      if (args[i + 1]) targets.push(args[++i]);
    } else if (name.startsWith('-')) {
      if (PS_WITH_VALUE.has(name)) i++;
    } else targets.push(args[i]);
  }
  return targets;
}

function joinWord(dir, file) {
  return {
    text: path.join(dir.text, path.basename(file.text)),
    dynamic: dir.dynamic || file.dynamic,
  };
}

function expandHome(text) {
  return text.replace(/^~(?=$|[\\/])/, os.homedir());
}

function isDirectory(file) {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

function isInTrash(word, state) {
  if (word.dynamic) return false;
  const target = path.resolve(state.cwd, expandHome(word.text));
  return isAncestorOrSelf(path.join(os.homedir(), '.Trash'), target);
}

function isInsideRoot(target, state) {
  const rel = path.relative(ROOT, onDisk(path.resolve(state.cwd, expandHome(target))));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isAncestorOrSelf(dir, of) {
  const rel = path.relative(dir, of);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isProtected(absolute) {
  if (
    absolute === os.homedir() ||
    path.parse(absolute).root === absolute ||
    isAncestorOrSelf(absolute, ROOT)
  )
    return true;
  const rel = path.relative(ROOT, absolute);
  // Any segment counts, so a package nested under the git root keeps its node_modules and caches.
  return (
    !rel.startsWith('..') &&
    !path.isAbsolute(rel) &&
    rel.split(path.sep).some((segment) => protectedDirs().has(segment))
  );
}

function setDecision(state, decision, reason) {
  if ((RANK[decision] ?? 0) > (RANK[state.decision] ?? 0)) {
    state.decision = decision;
    state.reason = reason;
  }
}
