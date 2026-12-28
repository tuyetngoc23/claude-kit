// Finds the heavy processes a Bash command would start (tests, builds, dev servers, headless Chrome,
// type-checks, installs) so the memory-guard can refuse to run them without a cap.
import { parseShell } from './shell.mjs';
import { packageScripts } from './policy.mjs';
import { plainTool } from './shell-args.mjs';

export const GUARD_COMMAND = 'ckit guard';
export const SERVE_COMMAND = 'ckit serve ensure';
export const LABEL_RANK = [
  'default',
  'chrome',
  'agent',
  'install',
  'typecheck',
  'serve',
  'tests',
  'build',
  'verify',
];
// `ckit verify` and `ckit guard run` already run under the guard, so they are never wrapped twice.
const CKIT_BIN = /(?:^|\/)bin\/ckit$/;
const LEGACY_GUARDED = [
  /memory-guard\/scripts\/guard\.mjs$/,
  /verify-changes\/scripts\/verify\.mjs$/,
];
const MAX_DEPTH = 4;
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
const WRAPPERS = {
  nice: ['-n', '--adjustment'],
  ionice: ['-c', '-n', '--class', '--classdata'],
  time: ['-f', '-o', '--format', '--output'],
  timeout: ['-s', '-k', '--signal', '--kill-after'],
  nohup: [],
  env: ['-u', '--unset', '-C', '--chdir', '-P'],
  stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'],
  sudo: ['-u', '-g', '--user', '--group'],
  command: [],
  exec: [],
  builtin: [],
  noglob: [],
  nocorrect: [],
  arch: ['-arch', '-d', '-e'],
  caffeinate: ['-t', '-w'],
  'sandbox-exec': ['-f', '-n', '-p', '-D'],
  script: ['-t'],
  taskpolicy: ['-d', '-g', '-c', '-t', '-l', '-p'],
  xcrun: ['-sdk', '--sdk', '-toolchain', '--toolchain'],
};
const POSITIONALS_BEFORE_COMMAND = { timeout: 1, script: 1 };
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
const RUNNER_WITH_VALUE = new Set(['-p', '--package', '--cache', '--userconfig', '--registry']);
const PNPM_WITH_VALUE = new Set([
  '--filter',
  '-F',
  '-C',
  '--dir',
  '--reporter',
  '--loglevel',
  '--store-dir',
  '--modules-dir',
]);
const NG_LABELS = {
  test: 'tests',
  t: 'tests',
  e2e: 'tests',
  build: 'build',
  b: 'build',
  'extract-i18n': 'build',
  serve: 'serve',
  s: 'serve',
  dev: 'serve',
  lint: 'default',
  l: 'default',
};
// The names with a space are those of the macOS applications.
const CHROME =
  /^(google[- ]chrome(-stable|-beta|-unstable| for testing)?|chromium(-browser)?|chrome|msedge|microsoft edge|brave([- ]browser)?)$/;
const TEST_RUNNERS = new Set([
  'karma',
  'jasmine',
  'playwright',
  'cypress',
  'vitest',
  'jest',
  'mocha',
  'lighthouse',
  'puppeteer',
  'web-test-runner',
  'test-storybook',
]);
const TYPECHECKERS = new Set(['tsc', 'ngc', 'vue-tsc', 'tsgo']);
const BUNDLERS = new Set(['webpack', 'rollup', 'tsup', 'esbuild', 'rspack', 'parcel', 'rolldown']);
const SERVE_FLAGS = new Set(['serve', '--serve', '-w', '--watch', 'watch']);
// A watcher rebuilds files and has no port; only these make a bundler a server to share.
const SERVER_FLAGS = new Set(['serve', '--serve']);
// With one of these a server command prints and exits: nothing to share, and nothing to cap.
const INFO_FLAGS = new Set(['--help', '--version']);
const GUARD_WITH_VALUE = new Set([
  '--label',
  '--session',
  '--wait',
  '--reserve',
  '--cap',
  '--idle',
  '--idle-file',
]);
const PLAIN_WORD = /^[\w@%+=:,./${}-]+$/;
const ASSIGNMENT = /^([A-Za-z_]\w*=)(.*)$/s;
const PNPM_INSTALL = new Set([
  'install',
  'i',
  'add',
  'update',
  'up',
  'upgrade',
  'rebuild',
  'rb',
  'install-test',
  'it',
  'import',
  'dedupe',
]);
const NPM_INSTALL = new Set([
  'install',
  'i',
  'in',
  'ins',
  'inst',
  'add',
  'ci',
  'clean-install',
  'install-clean',
  'update',
  'up',
  'upgrade',
  'rebuild',
  'rb',
  'dedupe',
  'ddp',
  'install-test',
  'it',
]);
const YARN_INSTALL = new Set(['install', 'add', 'upgrade', 'up', 'import', 'dedupe']);
const BUN_INSTALL = new Set(['install', 'i', 'add', 'a', 'update', 'up', 'patch', 'link']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const VITE_COMMANDS = new Set(['dev', 'serve', 'preview', 'build', 'optimize']);
const FRAMEWORK_COMMANDS = new Set(['dev', 'start', 'preview', 'build', 'generate', 'export']);
const STORYBOOK_COMMANDS = new Set(['dev', 'build', 'init', 'add', 'upgrade', 'migrate']);
const KILLERS = new Set(['kill', 'pkill', 'killall', 'fuser']);
const XARGS_WITH_VALUE = new Set([
  ...['-a', '-d', '-E', '-I', '-J', '-L', '-n', '-P', '-R', '-S', '-s'],
  ...['--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-chars'],
]);

const newState = (scripts) => ({
  scripts,
  guarded: false,
  found: new Set(),
  servers: 0,
  serverCommand: null,
  serverFixed: false,
  kills: [],
  commands: [],
  chain: 0,
  chains: 0,
});

// `server` is set when the command starts a dev server: it names the command to hand to
// `ckit serve ensure`, or null when the server comes mixed with other heavy work.
export function classifyHeavy(command, { scripts = packageScripts() } = {}) {
  const state = newState(scripts);
  walk(command, state, 0);
  if (state.guarded || !state.found.size) return null;
  const label = [...state.found].sort((a, b) => LABEL_RANK.indexOf(b) - LABEL_RANK.indexOf(a))[0];
  if (!state.servers) return { label, server: null };
  const alone = state.found.size === 1 && state.serverCommand;
  return {
    label,
    server: { command: alone ? state.serverCommand.map(quoteWords).join(' && ') : null },
  };
}

export function serveCommand(command) {
  return `${SERVE_COMMAND} --shell '${command.replace(/'/g, `'\\''`)}'`;
}

// The kill commands of a line, also behind xargs, sudo or `bash -c`, and every command it holds;
// `chain` numbers the pipeline a command is part of. Text that is only data is never a kill.
export function killsIn(command, { scripts = {} } = {}) {
  const state = newState(scripts);
  walk(command, state, 0);
  return { kills: state.kills, commands: state.commands };
}

const quoteWords = (words) => words.map(quoteWord).join(' ');

// A variable stays outside the quotes so that the shell still sees an assignment.
function quoteWord(word) {
  if (PLAIN_WORD.test(word)) return word;
  const [, name = '', value = word] = ASSIGNMENT.exec(word) ?? [];
  return `${name}'${value.replace(/'/g, `'\\''`)}'`;
}

export function wrapCommand(command, { label = 'default', sessionId } = {}) {
  const session = sessionId ? ` --session ${sessionId}` : '';
  return `${GUARD_COMMAND} run --label ${label}${session} --shell '${command.replace(/'/g, `'\\''`)}'`;
}

export function programName(word) {
  if (typeof word !== 'string' || !word) return '';
  return plainTool(
    word
      .split(/[\\/]/)
      .pop()
      .toLowerCase()
      .replace(/\.(exe|cmd|bat|com)$/, ''),
  );
}

function walk(source, state, depth) {
  if (depth > MAX_DEPTH || typeof source !== 'string') return;
  let commands;
  try {
    commands = parseShell(source);
  } catch {
    return;
  }
  const moves = [];
  let chain = state.chains++;
  for (const cmd of commands) {
    const words = cmd.argv.map((word) => word.text);
    const before = state.servers;
    state.commands.push({ words, chain });
    state.chain = chain;
    visit(words, state, depth);
    // Outer levels overwrite inner ones: `pnpm dev` is the command to run, not the script behind it.
    if (state.servers > before && !state.serverFixed) state.serverCommand = [...moves, words];
    if (words[0] === 'cd') moves.push(words);
    if (!cmd.pipe) chain = state.chains++;
  }
}

function foundServer(state, args) {
  if (args.some((arg) => INFO_FLAGS.has(arg))) return;
  state.found.add('serve');
  state.servers++;
}

function visit(words, state, depth) {
  let i = 0;
  for (;;) {
    while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || RESERVED.has(words[i]))) i++;
    const program = programName(words[i]);
    // `function name { body`: the body's first command is in this same list of words.
    if (program === 'function') {
      i += 2;
      continue;
    }
    if (!program || HEADERS.has(program)) return;
    const wrapper = WRAPPERS[program];
    if (!wrapper) return inspect(program, words.slice(i + 1), state, depth);
    i = skipOptions(words, i + 1, new Set(wrapper)) + (POSITIONALS_BEFORE_COMMAND[program] ?? 0);
  }
}

function inspect(program, args, state, depth) {
  switch (program) {
    case 'node':
      return inspectNode(args, state, depth);
    case 'ckit':
      return inspectCkit(args, state, depth);
    case 'npx':
    case 'pnpx':
    case 'bunx':
      return inspectRunner(args, state, depth);
    case 'corepack':
      return visit(args, state, depth);
    case 'pnpm':
      return inspectPnpm(args, state, depth);
    case 'npm':
      return inspectNpm(args, state, depth);
    case 'yarn':
      return inspectYarn(args, state, depth);
    case 'bun':
      return inspectBun(args, state, depth);
    case 'ng':
      return inspectNg(args, state);
    case 'vite':
      return inspectVite(args, state);
    case 'storybook':
      return inspectStorybook(args, state);
    case 'build-storybook':
      return state.found.add('build');
    case 'start-storybook':
      return foundServer(state, args);
    case 'next':
    case 'nuxt':
    case 'astro':
      return inspectFramework(args, state);
    case 'agy':
      return state.found.add('agent');
    case 'eval':
      return walk(args.join(' '), state, depth + 1);
    case 'xargs':
      return inspectXargs(args, state);
    default:
      if (KILLERS.has(program))
        return void state.kills.push({ program, args, fed: false, chain: state.chain });
      if (SHELLS.has(program)) return inspectShell(args, state, depth);
      if (TYPECHECKERS.has(program)) state.found.add('typecheck');
      else if (CHROME.test(program) && args.some((arg) => /^--headless/.test(arg)))
        state.found.add('chrome');
      else if (TEST_RUNNERS.has(program)) state.found.add('tests');
      else if (BUNDLERS.has(program)) {
        if (args.some((arg) => SERVER_FLAGS.has(arg))) foundServer(state, args);
        else state.found.add(args.some((arg) => SERVE_FLAGS.has(arg)) ? 'serve' : 'build');
      }
  }
}

function inspectNode(args, state, depth) {
  const i = skipOptions(args, 0, NODE_WITH_VALUE);
  const script = (args[i] ?? '').replace(/\\/g, '/');
  if (!script) return;
  if (CKIT_BIN.test(script)) return inspectCkit(args.slice(i + 1), state, depth);
  if (LEGACY_GUARDED.some((re) => re.test(script))) {
    state.guarded = true;
    return;
  }
  if (/@angular\/cli\/bin\/ng(\.js)?$/.test(script)) return inspectNg(args.slice(i + 1), state);
  const bin = /(?:^|\/)node_modules\/\.bin\/([^/]+)$/.exec(script)?.[1];
  if (bin) visit([bin, ...args.slice(i + 1)], state, depth);
}

// `ckit serve` is neither heavy nor a guard for the rest of the line. `ckit guard run` guards
// its job, except a dev server: under it every session would start one of its own.
function inspectCkit(args, state, depth) {
  const i = args.findIndex((word) => !word.startsWith('-'));
  const sub = args[i];
  if (sub === 'verify') state.guarded = true;
  if (sub !== 'guard') return;
  const rest = args.slice(i + 1);
  const j = rest.findIndex((word) => !word.startsWith('-'));
  if (rest[j] !== 'run') return;
  const job = newState(state.scripts);
  const words = guardedJob(rest.slice(j + 1), job, depth);
  if (!job.servers) return void (state.guarded = true);
  for (const label of job.found) state.found.add(label);
  state.servers += job.servers;
  state.serverCommand = job.serverCommand ?? (words ? [words] : null);
  state.serverFixed = true;
}

// Reads the job of a `guard run` into `job`; returns its words when it was given after `--`.
function guardedJob(args, job, depth) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--shell') return void walk(args[i + 1] ?? '', job, depth + 1);
    if (args[i] === '--') {
      visit(args.slice(i + 1), job, depth + 1);
      return args.slice(i + 1);
    }
    if (GUARD_WITH_VALUE.has(args[i])) i++;
  }
  return null;
}

function inspectRunner(args, state, depth) {
  const i = skipOptions(args, 0, RUNNER_WITH_VALUE);
  const bin = args[i];
  if (!bin) return;
  const name = bin.replace(/^(@?[^@]+)@.*$/, '$1');
  visit([name === '@angular/cli' ? 'ng' : name, ...args.slice(i + 1)], state, depth);
}

function inspectPnpm(args, state, depth) {
  const i = skipOptions(args, 0, PNPM_WITH_VALUE);
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (!sub) return;
  if (PNPM_INSTALL.has(sub)) return state.found.add('install');
  if (sub === 'dlx' || sub === 'exec') return inspectRunner(rest, state, depth);
  if (sub === 'run' || sub === 'run-script') return runNamedScript(rest, state, depth);
  if (sub === 't') return runScript('test', state, depth);
  if (['test', 'start', 'stop', 'restart'].includes(sub) || state.scripts[sub] !== undefined)
    runScript(sub, state, depth);
}

function inspectNpm(args, state, depth) {
  const i = skipOptions(args, 0, new Set());
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (!sub) return;
  if (NPM_INSTALL.has(sub)) return state.found.add('install');
  if (sub === 'exec' || sub === 'x') return inspectRunner(rest, state, depth);
  if (['run', 'run-script', 'rum', 'urn'].includes(sub)) return runNamedScript(rest, state, depth);
  if (['t', 'tst'].includes(sub)) return runScript('test', state, depth);
  if (['test', 'start', 'stop', 'restart'].includes(sub)) runScript(sub, state, depth);
}

function inspectYarn(args, state, depth) {
  const index = args.findIndex((word) => !word.startsWith('-'));
  const sub = index >= 0 ? args[index] : undefined;
  const rest = index >= 0 ? args.slice(index + 1) : [];
  if (!sub || YARN_INSTALL.has(sub)) return state.found.add('install');
  if (sub === 'dlx' || sub === 'exec') return inspectRunner(rest, state, depth);
  if (sub === 'run') return runNamedScript(rest, state, depth);
  if (state.scripts[sub] !== undefined) runScript(sub, state, depth);
}

function inspectBun(args, state, depth) {
  const index = args.findIndex((word) => !word.startsWith('-'));
  const sub = index >= 0 ? args[index] : undefined;
  const rest = index >= 0 ? args.slice(index + 1) : [];
  if (!sub) return;
  if (BUN_INSTALL.has(sub)) return state.found.add('install');
  if (sub === 'x') return inspectRunner(rest, state, depth);
  if (sub === 'run') return runNamedScript(rest, state, depth);
  if (sub === 'test') return state.found.add('tests');
  if (sub === 'build') return state.found.add('build');
  if (state.scripts[sub] !== undefined) runScript(sub, state, depth);
}

function inspectNg(args, state) {
  const sub = args.find((word) => !word.startsWith('-'));
  const label = NG_LABELS[sub];
  if (label === 'serve') foundServer(state, args);
  else if (label) state.found.add(label);
}

// The first bare word, unless it is the value of the option before it: `vite --port 5174` has none.
function subCommand(args, known) {
  return args.find(
    (word, i) => !word.startsWith('-') && (known.has(word) || !args[i - 1]?.startsWith('-')),
  );
}

function inspectVite(args, state) {
  const sub = subCommand(args, VITE_COMMANDS);
  if (sub === 'build') state.found.add('build');
  else if (!sub || ['dev', 'serve', 'preview'].includes(sub)) foundServer(state, args);
}

function inspectStorybook(args, state) {
  const sub = subCommand(args, STORYBOOK_COMMANDS);
  if (sub === 'build') state.found.add('build');
  else if (!sub || sub === 'dev') foundServer(state, args);
  else if (['init', 'add', 'upgrade', 'migrate', 'automigrate'].includes(sub))
    state.found.add('install');
}

function inspectFramework(args, state) {
  const sub = subCommand(args, FRAMEWORK_COMMANDS);
  if (sub === 'build' || sub === 'generate' || sub === 'export') state.found.add('build');
  else if (!sub || ['dev', 'start', 'preview'].includes(sub)) foundServer(state, args);
}

// Only a kill is followed through xargs; anything else it runs is classified as before.
function inspectXargs(args, state) {
  const rest = args.slice(skipOptions(args, 0, XARGS_WITH_VALUE));
  const program = programName(rest[0]);
  if (KILLERS.has(program))
    state.kills.push({ program, args: rest.slice(1), fed: true, chain: state.chain });
}

function inspectShell(args, state, depth) {
  for (let i = 0; i < args.length; i++) {
    const text = args[i];
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(text)) return walk(args[i + 1] ?? '', state, depth + 1);
    if (['-o', '+o', '-O', '+O'].includes(text)) i++;
    else if (!text.startsWith('-') && !text.startsWith('+')) return;
  }
}

function runNamedScript(args, state, depth) {
  const name = args.find((word) => !word.startsWith('-'));
  if (name) runScript(name, state, depth);
}

function runScript(name, state, depth) {
  const body = state.scripts[name];
  if (typeof body === 'string') walk(body, state, depth + 1);
}

function skipOptions(words, start, withValue) {
  let i = start;
  while (i < words.length) {
    const text = words[i];
    if (text === '--') return i + 1;
    if (!text.startsWith('-') || text === '-') return i;
    i += withValue.has(text) ? 2 : 1;
  }
  return i;
}
