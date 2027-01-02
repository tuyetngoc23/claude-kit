// What a shell command would install or download, and what the session guard says about it.
// Pure rules: the caller supplies what is already on the machine through `lookup`.

const set = (text) => new Set(text.split(' '));

export const DEPENDENCY_VERBS = {
  npm: set(
    'install i in ins inst insta instal isnt isnta isntal isntall add ci clean-install ic install-clean uninstall un unlink remove rm r update up upgrade udpate dedupe ddp prune link ln rebuild rb install-test it install-ci-test cit',
  ),
  pnpm: set(
    'install i add remove rm uninstall un update up upgrade patch patch-commit patch-remove link ln unlink import rebuild rb prune dedupe fetch install-test it',
  ),
  yarn: set('add install remove upgrade up link unlink import dedupe'),
  bun: set('install i add a remove rm uninstall update up link unlink patch pm'),
};
export const DEPENDENCY_REASON =
  'changes dependencies or the lockfile shared by every session; confirm first.';
export const PACKAGE_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
export const PACKAGE_SPEC = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(@[\w.^~<>=|*+-]+)?$/i;
// Coarse on purpose: only used to stay cautious about a command the parser could not read.
export const INSTALL_WORD =
  /\b(npx|pnpx|pnx|bunx|dlx)\b|\b(npm|pnpm|pn|yarn|bun|pip3?|pipx|cargo|gem|brew|port|mas|go|apt|apt-get|snap|playwright|corepack|ckit)\s+(-\S+\s+)*(i|install|installs|reinstall|upgrade|bundle|tap|get|add|ci|create|exec|x|prepare|global)\b|\b(softwareupdate|installer|xcode-select)\s+-|\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?\w*sh\b/;

const EMPTY = new Set();
const MIN_WHY = 10;
const MAX_QUOTE = 300;
const NO_PROMPT_MODES = set('dontAsk bypassPermissions');
const JS_FAMILIES = set('npm pnpm yarn bun');
const DRY_RUN_FAMILIES = set('npm bun');
const DOWNLOADER = /^(curl|wget)$/;
const FETCHED = /^(\$\(|`|<\()\s*(sudo\s+)?(curl|wget)\b/;
const LOCAL_PATH = /^(\.|\/|~|file:)/;
const SHELLS = set('sh bash zsh dash ksh fish');
const SCRIPT_HOSTS = set('python python3 node perl ruby eval source .');
const INLINE_CODE = set('-c -e -m -p --eval --print');
const NPM_ADD = set('install i in ins inst insta instal isnt isnta isntal isntall add');
const NPM_BARE = set(
  'ci clean-install ic install-clean install-test it install-ci-test cit update up upgrade udpate dedupe ddp link ln',
);
const NPM_CREATE = set('create init innit');
const NPM_WITH_VALUE = set(
  '--prefix -C --cache --registry --userconfig -w --workspace --loglevel --tag --location --omit --include',
);
const PNPM_BARE = set('install i install-test it update up upgrade import dedupe fetch link ln');
const PNPM_WITH_VALUE = set(
  '--filter -F -C --dir --reporter --loglevel --store-dir --modules-dir --registry --save-prefix --save-catalog-name --allow-build --lockfile-dir --cpu --os --libc --config',
);
const YARN_BARE = set('install upgrade up import dedupe link');
const YARN_WITH_VALUE = set('--cwd --mutex --cache-folder --modules-folder');
const BUN_BARE = set('update up link');
const BUN_WITH_VALUE = set('--cwd -c --config');
const MANAGED_ACTIONS = set('add keep remove');
const MANAGED_WITH_VALUE = set('--why --session');
const RUNNER_NEVER = set('--no-install --no --help -h --version -v');
const RUNNER_WITH_VALUE = set(
  '--cache --userconfig --registry -w --workspace --allow-build --cpu --os --libc -C --dir --store-dir --loglevel --reporter',
);
const PIP_WITH_VALUE = set(
  '-r --requirement -c --constraint -e --editable -t --target -i --index-url --extra-index-url -f --find-links --prefix --root --python --platform --python-version --implementation --abi --upgrade-strategy --cache-dir --src --only-binary --no-binary --progress-bar --report --trusted-host --config-settings',
);
const BREW_VERBS = set('install reinstall upgrade version-install tap bundle exec x');
const BREW_BUNDLE = set('install upgrade');
const INSTALLER_QUERY =
  /^-(dominfo|volinfo|pkginfo|query|vers|help|config|listiso|showChoices(XML|AfterApplyingChangesXML))$/;
const UPDATE_FETCHES =
  /^(--install|--download|--fetch-full-installer|--install-rosetta|-[a-zA-Z]*[id][a-zA-Z]*)$/;
const APT = {
  system: true,
  verbs: ['install'],
  withValue: ['-o', '--option', '-t', '--target-release', '-c', '--config-file'],
  query: ['-s', '--simulate', '--dry-run', '--just-print', '--no-act'],
  normalize: (name) => name.split('=')[0],
};
const MANAGERS = {
  pipx: { verbs: ['install'], remove: (names) => `pipx uninstall ${names}` },
  cargo: {
    verbs: ['install'],
    projectVerbs: ['add'],
    withValue: ['--version', '--vers', '--git', '--branch', '--tag', '--rev', '--path', '--root'],
    remove: (names) => `cargo uninstall ${names}`,
  },
  gem: {
    verbs: ['install'],
    withValue: ['-v', '--version', '-i', '--install-dir', '-n', '--bindir', '-s', '--source'],
    normalize: (name) => name.split(':')[0],
    remove: (names) => `gem uninstall -x ${names}`,
  },
  port: {
    system: true,
    verbs: ['install'],
    updates: ['upgrade'],
    aside: /^[+@]/,
    remove: (names) => `sudo port uninstall ${names}`,
  },
  mas: { verbs: ['install', 'get', 'purchase', 'lucky'], updates: ['upgrade', 'update'] },
  go: {
    verbs: ['install'],
    projectVerbs: ['get'],
    query: ['-n'],
    normalize: (name) => name.split('@')[0].split('/').pop(),
    remove: (names) => `rm ${names.replace(/(\S+)/g, '"$(go env GOPATH)/bin/$1"')}`,
  },
  apt: { ...APT, remove: (names) => `sudo apt remove -- ${names}` },
  'apt-get': { ...APT, remove: (names) => `sudo apt-get remove -- ${names}` },
  snap: {
    system: true,
    verbs: ['install'],
    withValue: ['--channel', '--revision', '--cohort'],
    remove: (names) => `sudo snap remove ${names}`,
  },
};
// Playwright and Cypress keep downloads where the system keeps caches; the others use ~/.cache.
const CACHES = process.platform === 'darwin' ? '~/Library/Caches' : '~/.cache';
const COREPACK = ['a package manager release', '~/.cache/node/corepack', 'corepack cache clean'];
const DOWNLOADS = {
  'playwright install': [
    'browser binaries (hundreds of MB)',
    `${CACHES}/ms-playwright`,
    'npx playwright uninstall --all',
  ],
  'playwright install-deps': [
    'system libraries for the browsers (apt, needs sudo)',
    'the system',
    'sudo apt remove -- <the packages it lists>',
  ],
  'cypress install': [
    'the Cypress binary (hundreds of MB)',
    `${CACHES}/Cypress`,
    'npx cypress cache clear',
  ],
  'puppeteer browsers': [
    'a browser binary (hundreds of MB)',
    '~/.cache/puppeteer',
    'npx puppeteer browsers clear',
  ],
  'corepack prepare': COREPACK,
  'corepack install': COREPACK,
  'corepack use': COREPACK,
  'corepack up': COREPACK,
};
const DOWNLOAD_PROGRAMS = set('playwright cypress puppeteer corepack');
const DETECTORS = {
  ckit: managed,
  npm,
  pnpm,
  pn: pnpm,
  yarn,
  bun,
  npx: (args) => runner('npx', 'npm', args, true),
  pnpx: (args) => runner('pnpx', 'pnpm', args, false),
  pnx: (args) => runner('pnx', 'pnpm', args, false),
  bunx: (args) => runner('bunx', 'bun', args, true),
  pip: (args, program) => pip(program, args),
  pip3: (args, program) => pip(program, args),
  python: pythonModule,
  python3: pythonModule,
  brew,
  installer: (args, program) =>
    has(wordSet(args), '-pkg', '-package') &&
    !args.some((word) => INSTALLER_QUERY.test(word.text)) &&
    wholeLine(program, args),
  softwareupdate: (args, program) =>
    args.some((word) => UPDATE_FETCHES.test(word.text)) && wholeLine(program, args),
  'xcode-select': (args, program) => has(wordSet(args), '--install') && wholeLine(program, args),
};

// `@scope/name@1.2.3` → `@scope/name`; `name@tag` → `name`.
export const packageName = (spec) => /^(@[^/@]+\/[^@]+|[^@]+)/.exec(spec)?.[1] ?? spec;

export const isDependencyReason = (reason) => String(reason).endsWith(DEPENDENCY_REASON);

export const canPrompt = (mode) => !NO_PROMPT_MODES.has(mode);

// A help or dry-run invocation of a package manager installs nothing.
export const isQuery = (family, args) =>
  args.some(
    ({ text }) =>
      text === '--help' || text === '-h' || (text === '--dry-run' && DRY_RUN_FAMILIES.has(family)),
  );

// True when a command hands downloaded bytes to the next one in its pipeline.
export const feedsDownload = (cmd, carried = false) =>
  Boolean(cmd.pipe) && (carried || cmd.argv.some((word) => DOWNLOADER.test(baseName(word.text))));

// `piped`: stdin comes from a download. `fed`: the arguments come from xargs.
export function detectInstall(program, args, { piped = false, fed = false } = {}) {
  const detector = Object.hasOwn(DETECTORS, program)
    ? DETECTORS[program]
    : Object.hasOwn(MANAGERS, program)
      ? generic
      : DOWNLOAD_PROGRAMS.has(program)
        ? download
        : null;
  const found = detector?.(args, program) || remoteScript(program, args, piped);
  if (!found) return null;
  // Names read from xargs are as invisible to the user as names built from a variable.
  return fed ? { ...found, dynamic: true } : found;
}

// `ckit installs <action> …` as the guard and the command itself both read it: one parser, so the
// command can never act on more than the guard showed the user.
export function managedCall(args) {
  const first = args.findIndex((word) => !word.text.startsWith('-'));
  if (first < 0 || args[first].text !== 'installs') return null;
  const { flags, values, rest } = parse(args.slice(first + 1), MANAGED_WITH_VALUE);
  const why = values['--why']?.at(-1);
  return {
    action: rest[0]?.text ?? '',
    flags,
    why: why && !why.dynamic ? why.text : '',
    session: values['--session']?.at(-1)?.text ?? '',
    words: rest.slice(1),
  };
}

function managed(args) {
  const call = managedCall(args);
  if (!call || !MANAGED_ACTIONS.has(call.action) || has(call.flags, '--help', '-h')) return null;
  return {
    kind: call.action,
    tool: `ckit installs ${call.action}`,
    family: 'ckit',
    project: call.flags.has('--project'),
    why: call.why,
    ...named(call.words),
  };
}

function npm(args) {
  const { index, sub } = subcommand(args, NPM_WITH_VALUE);
  if (!sub) return null;
  const rest = args.slice(index + 1);
  if (sub === 'exec' || sub === 'x') return runner('npm exec', 'npm', rest, true);
  if (NPM_CREATE.has(sub)) return creator('npm', rest);
  const adds = NPM_ADD.has(sub);
  if ((!adds && !NPM_BARE.has(sub)) || isQuery('npm', args)) return null;
  const { flags, values, rest: words } = parse(without(args, index), NPM_WITH_VALUE);
  const tool = `npm ${sub}`;
  const packages = named(adds ? words : []);
  if (has(flags, '-g', '--global') || values['--location']?.some((word) => word.text === 'global'))
    return machineWide(`${tool} -g`, 'npm', packages, 'npm rm -g');
  if (packages.specs.length && flags.has('--no-save'))
    return { kind: 'no-save', tool, family: 'npm', ...packages };
  return { kind: 'project', tool, family: 'npm', ...packages };
}

function pnpm(args) {
  const { index, sub } = subcommand(args, PNPM_WITH_VALUE);
  if (!sub) return null;
  const rest = args.slice(index + 1);
  if (sub === 'dlx') return runner('pnpm dlx', 'pnpm', rest, false);
  if (sub === 'create') return creator('pnpm', rest);
  if ((sub !== 'add' && !PNPM_BARE.has(sub)) || isQuery('pnpm', args)) return null;
  const { flags, rest: words } = parse(without(args, index), PNPM_WITH_VALUE);
  const tool = `pnpm ${sub}`;
  const packages = named(sub === 'add' ? words : []);
  if (has(flags, '-g', '--global'))
    return machineWide(`${tool} -g`, 'pnpm', packages, 'pnpm remove -g');
  return { kind: 'project', tool, family: 'pnpm', ...packages };
}

function yarn(args) {
  if (isQuery('yarn', args)) return null;
  const { index, sub } = subcommand(args, YARN_WITH_VALUE);
  // A bare `yarn` installs; `yarn --version` only prints.
  if (index < 0)
    return has(new Set(args.map((word) => word.text)), '--version', '-v')
      ? null
      : { kind: 'project', tool: 'yarn install', family: 'yarn', ...named([]) };
  if (!sub) return null;
  const rest = args.slice(index + 1);
  if (sub === 'dlx') return runner('yarn dlx', 'yarn', rest, false);
  if (sub === 'create') return creator('yarn', rest);
  if (sub === 'global') {
    if (rest[0]?.text !== 'add') return null;
    const packages = named(parse(rest.slice(1)).rest);
    return machineWide('yarn global add', 'yarn', packages, 'yarn global remove');
  }
  if (sub !== 'add' && !YARN_BARE.has(sub)) return null;
  const packages = named(sub === 'add' ? parse(rest).rest : []);
  return { kind: 'project', tool: `yarn ${sub}`, family: 'yarn', ...packages };
}

function bun(args) {
  const { index, sub } = subcommand(args, BUN_WITH_VALUE);
  if (!sub) return null;
  const rest = args.slice(index + 1);
  if (sub === 'x') return runner('bunx', 'bun', rest, true);
  if (sub === 'create') return creator('bun', rest);
  const adds = sub === 'add' || sub === 'a' || sub === 'install' || sub === 'i';
  if ((!adds && !BUN_BARE.has(sub)) || isQuery('bun', args)) return null;
  const { flags, rest: words } = parse(without(args, index), BUN_WITH_VALUE);
  const tool = `bun ${sub}`;
  const packages = named(adds ? words : []);
  if (has(flags, '-g', '--global'))
    return machineWide(`${tool} -g`, 'bun', packages, 'bun remove -g');
  if (packages.specs.length && flags.has('--no-save'))
    return { kind: 'no-save', tool, family: 'bun', ...packages };
  return { kind: 'project', tool, family: 'bun', ...packages };
}

// `localFirst` runners (npx, bunx) use a copy from the project or the machine before downloading.
function runner(tool, family, args, localFirst) {
  const packages = [];
  let call = false;
  let i = 0;
  for (; i < args.length; i++) {
    const text = args[i].text;
    if (text === '--') {
      i++;
      break;
    }
    if (!text.startsWith('-')) break;
    if (RUNNER_NEVER.has(text)) return null;
    const eq = text.indexOf('=');
    const name = eq > 0 ? text.slice(0, eq) : text;
    if (name === '-p' || name === '--package')
      packages.push(eq > 0 ? { ...args[i], text: text.slice(eq + 1) } : args[++i]);
    else if (name === '--call' || (name === '-c' && family === 'npm')) {
      call = true;
      if (eq < 0) i++;
    } else if (RUNNER_WITH_VALUE.has(name) && eq < 0) i++;
  }
  const listed = packages.filter(Boolean);
  const command = call ? null : args[i];
  const words = listed.length ? listed : command ? [command] : [];
  if (!words.length || words.every((word) => LOCAL_PATH.test(word.text))) return null;
  return {
    kind: 'runner',
    tool,
    family,
    localFirst,
    command: command && !listed.length ? command.text : null,
    ...named(words),
  };
}

// `npm create vite` runs the package `create-vite`; a scope keeps its own `create` package.
function creator(family, args) {
  if (has(new Set(args.map((arg) => arg.text)), '--help', '-h')) return null;
  const word = parse(args, NPM_WITH_VALUE).rest[0];
  if (!word) return null;
  const [, scope = '', name = '', version = ''] =
    /^(@[^/@]+)?\/?([^@]*)(@.*)?$/.exec(word.text) ?? [];
  const spec = `${scope ? `${scope}/` : ''}${name ? `create-${name}` : 'create'}${version}`;
  return {
    kind: 'runner',
    tool: `${family} create`,
    family,
    localFirst: false,
    command: null,
    specs: [spec],
    names: [packageName(spec)],
    dynamic: word.dynamic,
  };
}

function pythonModule(args, program) {
  if (args[0]?.text !== '-m' || args[1]?.text !== 'pip') return null;
  return pip(`${program} -m pip`, args.slice(2));
}

function pip(tool, args) {
  const { index, sub } = subcommand(args);
  if (sub !== 'install') return null;
  const { flags, rest } = parse(args.slice(index + 1), PIP_WITH_VALUE);
  if (has(flags, '--help', '-h', '--dry-run')) return null;
  const words = rest.filter((word) => !LOCAL_PATH.test(word.text));
  const label = `${tool} install`;
  if (!words.length) return { kind: 'project', tool: label, family: 'pip', ...named([]) };
  const packages = named(words, (name) => name.split(/[=<>!~[;]/)[0]);
  // An upgrade in place has no clean undo, so no removal command is offered for it.
  const remove = has(flags, '-U', '--upgrade')
    ? null
    : `${tool} uninstall -y ${packages.names.join(' ')}`;
  return { kind: 'user', tool: label, family: 'pip', ...packages, remove };
}

// `brew upgrade` and what a Brewfile lists change packages that are there: no command undoes that.
function brew(args) {
  const { index, sub } = subcommand(args);
  if (!BREW_VERBS.has(sub)) return null;
  const { flags, rest } = parse(args.slice(index + 1), new Set(['--file']));
  if (has(flags, '--help', '-h', '-n', '--dry-run')) return null;
  if (sub === 'tap' && !rest.length) return null;
  if (sub === 'bundle' && rest.length && !BREW_BUNDLE.has(rest[0].text)) return null;
  const listed = sub === 'bundle' || sub === 'exec' || sub === 'x' ? [] : rest;
  // A tap is named by its first word, and a version (`node@20`) is a part of a formula's name.
  const packages = named(sub === 'tap' ? listed.slice(0, 1) : listed, (name) => name);
  const undo = sub === 'upgrade' ? null : sub === 'tap' ? 'brew untap' : 'brew uninstall';
  const remove = undo && packages.names.length ? `${undo} ${packages.names.join(' ')}` : null;
  return { kind: 'user', tool: `brew ${sub}`, family: 'brew', ...packages, remove };
}

// The installers of macOS name what they install in their options, so the whole line is shown.
const wholeLine = (program, args) => ({
  kind: 'user',
  tool: [program, ...args.map((word) => word.text)].join(' '),
  family: program,
  ...named([]),
  dynamic: args.some((word) => word.dynamic),
  remove: null,
});

function generic(args, program) {
  const manager = MANAGERS[program];
  const { index, sub } = subcommand(args);
  const project = manager.projectVerbs?.includes(sub);
  const updates = manager.updates?.includes(sub);
  if (!sub || (!project && !updates && !manager.verbs.includes(sub))) return null;
  const { flags, rest } = parse(args.slice(index + 1), new Set(manager.withValue ?? []));
  if (has(flags, '--help', '-h', ...(manager.query ?? []))) return null;
  const tool = `${program} ${sub}`;
  if (project) return { kind: 'project', tool, family: program, ...named(rest) };
  const packages = named(
    rest.filter((word) => !manager.aside?.test(word.text)),
    manager.normalize,
  );
  // An update in place has no clean undo, so no removal command is offered for it.
  const removable = !updates && packages.names.length > 0;
  return {
    kind: manager.system && !updates ? 'system' : 'user',
    tool,
    family: program,
    ...packages,
    remove: (removable && manager.remove?.(packages.names.join(' '))) || null,
  };
}

function download(args, program) {
  const { index, sub } = subcommand(args);
  const key = `${program} ${sub}`;
  if (!sub || !Object.hasOwn(DOWNLOADS, key)) return null;
  const { flags, rest } = parse(args.slice(index + 1));
  if (has(flags, '--help', '-h', '--dry-run')) return null;
  if (program === 'puppeteer' && rest[0]?.text !== 'install') return null;
  const [what, where, remove] = DOWNLOADS[key];
  const tool = program === 'puppeteer' ? 'puppeteer browsers install' : key;
  return { kind: 'download', tool, family: program, what, where, remove, ...named([]) };
}

// The words an interpreter runs as code, and whether it takes the script from stdin instead.
function codeOf(program, args) {
  if (program === 'eval') return { words: args, stdin: false };
  const shell = SHELLS.has(program);
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (shell ? /^-[a-zA-Z]*c[a-zA-Z]*$/.test(text) : INLINE_CODE.has(text))
      return { words: args.slice(i + 1, i + 2), stdin: false };
    if (shell && /^-[a-zA-Z]*s[a-zA-Z]*$/.test(text)) return { words: [], stdin: true };
    if (shell && ['-o', '+o', '-O', '+O'].includes(text)) i++;
    else if (text === '-' || !/^[-+]/.test(text))
      return { words: [args[i]], stdin: text === '-' || text === '/dev/stdin' };
  }
  return { words: [], stdin: program !== 'source' && program !== '.' };
}

function remoteScript(program, args, piped) {
  if (!SHELLS.has(program) && !SCRIPT_HOSTS.has(program)) return null;
  const code = codeOf(program, args);
  const fetched = code.words.some((word) => word.dynamic && FETCHED.test(word.text));
  if (!fetched && !(piped && code.stdin)) return null;
  return { kind: 'script', tool: program, family: 'script', ...named([]) };
}

function machineWide(tool, family, packages, removeCommand) {
  const remove = packages.names.length ? `${removeCommand} ${packages.names.join(' ')}` : null;
  return { kind: 'global', tool, family, ...packages, remove };
}

export function installVerdict(detections, { mode = 'default', note = '', lookup = {} } = {}) {
  const items = detections.map((detection) => judge(detection, lookup)).filter(Boolean);
  if (!items.length) return { decision: null, reason: '', notes: [] };
  const texts = (list) => [...new Set(list.map((item) => item.text))];
  const denied = items.filter((item) => item.decision === 'deny');
  if (denied.length) return { decision: 'deny', reason: texts(denied).join('\n'), notes: [] };
  const lines = texts(items);
  if (!canPrompt(mode))
    return {
      decision: 'deny',
      reason: `install-guard: this needs the user's consent, and the current permission mode (${mode}) cannot ask for it. Do not work around it: tell the user what is missing and why; they can run the command themselves with \`! <command>\`. What it would do:\n${lines.join('\n')}`,
      notes: [],
    };
  if (clip(note)) lines.push(`Claude's note: "${clip(note)}"`);
  return {
    decision: 'ask',
    reason: lines.join('\n'),
    notes: items.flatMap((item) => (item.note ? [item.note] : [])),
  };
}

function judge(detection, lookup) {
  const { kind, tool, family, names, specs, remove } = detection;
  if (detection.dynamic)
    return deny(
      'install-guard: name the packages literally (no variables, command substitution or xargs) so the user can see exactly what this would install or remove.',
    );
  const what = `\`${[tool, ...specs].join(' ')}\``;
  switch (kind) {
    case 'add':
      return judgeAdd(detection, lookup);
    case 'keep':
      return judgeKeep(detection, lookup);
    case 'remove':
      return judgeRemove(detection, lookup);
    case 'no-save':
      return deny(
        `install-guard: do not install into node_modules by hand. Run \`ckit installs add --project ${specs.join(' ')} --why "<reason>"\`: the user is asked once and \`ckit installs remove\` restores the project afterwards.`,
      );
    case 'runner':
      return judgeRunner(detection, lookup);
    case 'global':
      return ask(
        `STAYS on this machine: ${what} is a permanent machine-wide install that ckit will not remove${remove ? ` (\`${remove}\`)` : ''}. If it is only needed for this task, deny: Claude must use \`ckit installs add\`.`,
        detection,
      );
    case 'project':
      if (!names.length)
        return ask(
          `STAYS in this project: ${what} installs or updates its dependencies (and possibly the lockfile shared by every session).`,
        );
      return ask(
        `STAYS in this project: ${what} changes its dependencies (package files and the lockfile shared by every session).${JS_FAMILIES.has(family) ? ' For a package needed for one run only, deny: Claude must use `ckit installs add --project`.' : ''}`,
      );
    case 'user':
      return ask(
        `STAYS on this machine: ${what}. ${remove ? `ckit cannot remove it; uninstall with \`${remove}\` (its dependencies and download cache stay behind)` : 'ckit cannot undo it'}.`,
        detection,
      );
    case 'system':
      return ask(
        `STAYS on this machine: system package ${names.join(', ') || '(unnamed)'} (\`${tool}\`). Only you can remove it${remove ? `: \`${remove}\`` : ''}.`,
        detection,
      );
    case 'download':
      return ask(
        `STAYS on this machine: \`${tool}\` downloads ${detection.what} into ${detection.where}. Remove with \`${remove}\`.`,
        detection,
      );
    case 'script':
      return ask(
        `Remote installer: this runs a downloaded script with ${tool}. ckit cannot see what it installs or undo it.`,
        detection,
      );
    default:
      return null;
  }
}

function judgeAdd(detection, lookup) {
  const { names, specs, project } = detection;
  const why = clip(detection.why);
  if (!specs.length) return deny('install-guard: name the package to install.');
  if (!specs.every((spec) => PACKAGE_SPEC.test(spec)))
    return deny(
      'install-guard: `ckit installs add` takes npm registry packages only (name or name@version).',
    );
  if (why.length < MIN_WHY)
    return deny(
      'install-guard: say why. Run `ckit installs add <pkg> --why "<what is missing and why what is already on the machine cannot do it>"`; the user reads that text before deciding.',
    );
  const fate = 'It stays only if you approve a later keep request.';
  if (!project) return judgeTool(specs, why, fate, lookup);
  const target = lookup.project?.(detection.cwd);
  if (!target)
    return deny(
      'install-guard: there is no package.json here, so there is no project to install into. Use `ckit installs add` without --project for a command-line tool.',
    );
  if (!target.modules)
    return deny(
      `install-guard: the dependencies of ${target.label} are not installed, so nothing can be added temporarily. Installing them is the user's decision; ask first.`,
    );
  if (target.manager !== 'npm' && target.manager !== 'pnpm')
    return deny(
      `install-guard: \`ckit installs add --project\` supports npm and pnpm projects; ${target.label} uses ${target.manager ?? 'an unknown package manager'}. Tell the user what is missing; adding a dependency is their decision.`,
    );
  const present = names.filter((name) => lookup.inProject?.(detection.cwd, name));
  if (present.length)
    return deny(
      `install-guard: ${present.join(', ')} is already installed in ${target.label}; use it. Changing its version is the user's decision.`,
    );
  if (target.drift)
    return deny(
      `install-guard: in ${target.label}, ${target.drift}. A temporary install must not change anything else, so this is the user's decision: tell them what is missing.`,
    );
  const how =
    target.manager === 'pnpm'
      ? "package.json and pnpm-lock.yaml are edited now and restored when it is removed after the run; pnpm's shared store keeps the downloaded files until `pnpm store prune`."
      : 'package.json and the lockfile are not touched; it is removed after the run together with its download cache.';
  return ask(
    `TEMPORARY install: ${names.join(', ')} into node_modules of ${target.label} (${target.manager}). Why: "${why}". ${how} ${fate}`,
  );
}

function judgeTool(specs, why, fate, lookup) {
  for (const spec of specs) {
    const name = packageName(spec);
    const found = lookup.tool?.(spec) ?? {};
    if (found.conflict)
      return deny(
        `install-guard: ${name} ${found.conflict} is already in ckit's tool folder (\`ckit installs list\`); use it, or remove it first.`,
      );
    if (found.present)
      return deny(
        `install-guard: ${name} is already on this machine (${found.present}); run it directly. If that is a different program, name the version you need (${name}@<version>).`,
      );
  }
  return ask(
    `TEMPORARY install: ${specs.map(packageName).join(', ')}. Why: "${why}". It goes into ckit's own tool folder, not your global packages, and is removed after the run together with its download cache. ${fate}`,
  );
}

function judgeKeep({ names, why }, lookup) {
  const entries = names.map((name) => lookup.entry?.(name)).filter(Boolean);
  if (!entries.length) return null;
  if (clip(why).length < MIN_WHY)
    return deny(
      'install-guard: say why it is worth keeping: `ckit installs keep <name> --why "<how often and for what it will be needed>"`.',
    );
  const fate = [
    entries.some((entry) => entry.kind === 'tool')
      ? "a tool stays in ckit's tool folder for later sessions"
      : '',
    entries.some((entry) => entry.kind !== 'tool')
      ? 'a project package becomes a devDependency (package.json and the lockfile change)'
      : '',
  ]
    .filter(Boolean)
    .join('; ');
  return ask(
    `Claude proposes to KEEP ${names.join(', ')} after this task. Reason: "${clip(why)}". If you approve, ${fate}. \`ckit installs list\` shows it and \`ckit installs remove ${names[0]}\` deletes it.`,
  );
}

// Removing a temporary install is the cleanup the guard wants; undoing what the user chose to keep
// is theirs to confirm.
function judgeRemove({ names }, lookup) {
  const approved = names.filter((name) => lookup.approved?.(name));
  if (!approved.length) return null;
  return ask(
    `Claude wants to REMOVE ${approved.join(', ')}, which you approved to stay on this machine. Approve to delete it or drop it from ckit's list; deny to leave it as it is.`,
  );
}

function judgeRunner(detection, lookup) {
  const { tool, family, names, specs } = detection;
  const found = lookup.runner?.(detection) ?? {};
  if (found.present) return null;
  if (found.direct)
    return deny(
      `install-guard: ${names[0]} is already on this machine (${found.direct}); run \`${names[0]} …\` directly, \`${tool} ${specs[0]}\` would download another copy. If that is a different program, name the version you need (${tool} ${names[0]}@<version>).`,
    );
  const removable =
    family === 'npm'
      ? `\`ckit installs remove ${names[0]}\` deletes the installed copy`
      : `it sits in ${family}'s own cache`;
  return ask(
    `STAYS on this machine: \`${[tool, ...specs].join(' ')}\` downloads ${names.join(', ')} (not in this project, not installed, not cached). The copy is kept for later runs; ${removable}. To have it removed after this task instead, deny and tell Claude to install it temporarily.`,
    detection,
  );
}

const deny = (text) => ({ decision: 'deny', text });

function ask(text, detection) {
  if (!detection) return { decision: 'ask', text };
  const { kind, tool, family, names, specs, remove = null, where = null } = detection;
  return { decision: 'ask', text, note: { kind, tool, family, names, specs, remove, where } };
}

function clip(text) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > MAX_QUOTE ? `${flat.slice(0, MAX_QUOTE - 1)}…` : flat;
}

function named(words, normalize = packageName) {
  return {
    specs: words.map((word) => word.text),
    names: words.map((word) => normalize(word.text)),
    dynamic: words.some((word) => word.dynamic),
  };
}

function subcommand(args, withValue = EMPTY) {
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    if (!text.startsWith('-')) return { index: i, sub: args[i].dynamic ? null : text };
    if (withValue.has(text)) i++;
  }
  return { index: -1, sub: null };
}

const without = (args, index) => [...args.slice(0, index), ...args.slice(index + 1)];

const has = (flags, ...names) => names.some((name) => flags.has(name));

const wordSet = (args) => new Set(args.map((word) => word.text));

function parse(args, withValue = EMPTY) {
  const flags = new Set();
  const values = {};
  const rest = [];
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const text = word.text;
    if (literal || !text.startsWith('-') || text === '-') rest.push(word);
    else if (text === '--') literal = true;
    else {
      const eq = text.indexOf('=');
      const name = eq > 0 ? text.slice(0, eq) : text;
      flags.add(name);
      if (eq > 0) (values[name] ??= []).push({ ...word, text: text.slice(eq + 1) });
      else if (withValue.has(name) && i + 1 < args.length) (values[name] ??= []).push(args[++i]);
    }
  }
  return { flags, values, rest };
}

const baseName = (text) => text.split(/[\\/]/).pop();
