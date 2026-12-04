// ckit map: live repository snapshot (branch, runtimes, key versions, drift, tree) for the
// project-map skill. `map init` writes editable reference notes outside the repository by default.
// The snapshot always exits 0: a failing !`command` would abort the whole skill.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { packageManagerOf } from '../lib/project.mjs';
import { hasSharedConfig, sharedMapDir } from '../lib/repository.mjs';
import { IN_GIT, packageJson, projectConfigDir, readJson, ROOT, toPosix } from '../lib/root.mjs';
import { detectAdapter } from '../verify/adapters/index.mjs';
import { packages } from './doctor.mjs';

const FRAMEWORKS = [
  '@angular/core',
  'react',
  'react-dom',
  'vue',
  'vite',
  'typescript',
  'storybook',
];
const DUPLICATES_WORTH_SHOWING =
  /^(@angular\/|@ngrx\/|react(-dom)?$|rxjs$|typescript$|zone\.js$|tslib$|vite$)/;
const FEATURE_DIRS = new Set(['features', 'pages', 'modules', 'domains', 'routes', 'views']);
const I18N_DIRS = ['src/assets/i18n', 'src/i18n/locales', 'src/locales', 'public/locales'];
const NOTES = ['overview.md', 'catalogue.md', 'known-issues.md'];
const USAGE =
  'usage: ckit map | ckit map init [--shared | --into-project [--track]] [--force] | ckit map refs\n';

export function run(argv) {
  const [sub, ...rest] = argv;
  if (sub === 'init') return init(rest);
  if (sub === 'refs') return refs();
  if (sub === '--help' || sub === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (sub && sub !== 'snapshot') {
    process.stderr.write(USAGE);
    return 2;
  }
  process.stdout.write(`${snapshot().join('\n')}\n`);
  return 0;
}

export function snapshot() {
  const lines = [];
  const base = loadConfig();
  const adapter = detectAdapter(ROOT, base);
  const config = loadConfig({ adapterDefaults: adapter.defaults(ROOT, base) });
  const context = { lines, config, fileCounts: new Map() };
  for (const section of [runtime, versions, tree, workspaces, references]) {
    try {
      section(context);
    } catch (error) {
      lines.push(`(${section.name} unavailable: ${error.message})`);
    }
  }
  return lines;
}

function runtime({ lines, config }) {
  const branch = IN_GIT ? currentBranch() : 'none (not a git repository)';
  const integration = config.map.integrationBranch
    ? ` (integration branch: ${config.map.integrationBranch})`
    : '';
  lines.push(`branch ${branch}${integration}`);
  const nvmrc = read('.nvmrc')?.trim() || read('.node-version')?.trim() || 'none';
  const dockerfiles = fs.readdirSync(ROOT).filter((name) => name.startsWith('Dockerfile'));
  const dockerNode = new Set(
    dockerfiles.flatMap((name) =>
      [...(read(name) ?? '').matchAll(/^FROM\s+\S*?node:(?:node-)?(\d+)/gim)].map((m) => m[1]),
    ),
  );
  const localMajor = process.versions.node.split('.')[0];
  const differs =
    nvmrc !== 'none' && nvmrc.replace(/^v/, '').split('.')[0] !== localMajor
      ? ' (differs from .nvmrc)'
      : '';
  const pkg = packageJson(ROOT);
  lines.push(
    `node ${process.version}${differs} | .nvmrc ${nvmrc} | Dockerfiles node ${[...dockerNode].join(', ') || 'n/a'} | ${pkg.packageManager?.split('+')[0] ?? 'no packageManager field'} (lockfile: ${packageManagerOf()})`,
  );
}

// symbolic-ref names the branch even before the first commit; rev-parse covers a detached HEAD.
function currentBranch() {
  for (const args of [
    ['symbolic-ref', '--short', '-q', 'HEAD'],
    ['rev-parse', '--short', 'HEAD'],
  ]) {
    const run = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', timeout: 3000 });
    const out = run.status === 0 ? run.stdout.trim() : '';
    if (out) return args[0] === 'rev-parse' ? `detached at ${out}` : out;
  }
  return '?';
}

function versions({ lines, config }) {
  const pkg = packageJson(ROOT);
  const declared = { ...pkg.dependencies, ...pkg.devDependencies };
  if (!Object.keys(declared).length)
    return lines.push('key versions: no dependencies in the root package.json');
  const installed = (name) =>
    readJson(path.join(ROOT, 'node_modules', name, 'package.json'))?.version;
  const key = (config.map.keyPackages ?? [])
    .filter((name) => declared[name] || installed(name))
    .map((name) => `${name} ${installed(name) ?? 'missing'}`);
  lines.push(
    `key versions: ${key.slice(0, 7).join(' | ') || 'none of the configured key packages'}`,
  );
  if (key.length > 7) lines.push(`              ${key.slice(7).join(' | ')}`);
  const drift = Object.entries(declared)
    .filter(([name, range]) => installed(name) && !satisfies(installed(name), range))
    .map(([name, range]) => `${name} ${installed(name)} vs ${range}`);
  const missing = Object.keys(declared).filter((name) => !installed(name));
  lines.push(
    `declared vs installed: ${drift.join('; ') || 'all in range'}${missing.length ? `; not installed: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', …' : ''}` : ''}`,
  );
  const frameworks = FRAMEWORKS.filter((name) => installed(name));
  const conflicts = Object.keys(declared).flatMap((name) => {
    const meta = readJson(path.join(ROOT, 'node_modules', name, 'package.json'));
    return frameworks.flatMap((framework) => {
      const range = meta?.peerDependencies?.[framework];
      return range && !satisfies(installed(framework), range)
        ? [
            `${name}@${meta.version} wants ${framework} ${range} (installed ${installed(framework)})`,
          ]
        : [];
    });
  });
  lines.push(`peer conflicts: ${conflicts.join(', ') || 'none'}`);
  if (fs.existsSync(path.join(ROOT, 'node_modules', '.pnpm')))
    lines.push(
      `several versions in node_modules/.pnpm: ${duplicates(declared).join('; ') || 'none'}`,
    );
}

function duplicates(declared) {
  const found = new Map();
  for (const entry of fs.readdirSync(path.join(ROOT, 'node_modules', '.pnpm'))) {
    const match = /^(@[^+]+\+[^@]+|[^@+][^@]*)@([^_]+)/.exec(entry);
    const name = match?.[1].replace('+', '/');
    if (!name || !(name in declared || DUPLICATES_WORTH_SHOWING.test(name))) continue;
    if (!found.has(name)) found.set(name, new Set());
    found.get(name).add(match[2]);
  }
  return [...found]
    .filter(([, set]) => set.size > 1)
    .map(([name, set]) => `${name} ${[...set].sort().join(' + ')}`);
}

// One tree per source root: top-level layers with file counts, feature folders listed one by one.
function tree(context) {
  const roots = packages()
    .map((dir) => path.join(dir, 'src'))
    .filter((dir) => fs.existsSync(dir));
  if (!roots.length) return context.lines.push('src: none found');
  for (const src of roots) describeTree(src, context);
  const i18n = I18N_DIRS.map((rel) => path.join(ROOT, rel)).find((dir) => fs.existsSync(dir));
  if (i18n)
    context.lines.push(
      `${toPosix(path.relative(ROOT, i18n))}: ${fs.readdirSync(i18n).sort().join(' ')}`,
    );
}

function describeTree(src, { lines, fileCounts }) {
  const count = (dir) => countFiles(dir, fileCounts);
  const app = path.join(src, 'app');
  const base = fs.existsSync(app) && subdirs(app).length > 1 ? app : src;
  lines.push(`${toPosix(path.relative(ROOT, base))} (${count(base)} files)`);
  for (const layer of subdirs(base)) {
    const dir = path.join(base, layer);
    if (!FEATURE_DIRS.has(layer)) {
      lines.push(
        `  ${layer}/ (${count(dir)}): ${
          subdirs(dir)
            .map((child) => `${child}(${count(path.join(dir, child))})`)
            .join(' ') || '-'
        }`,
      );
      continue;
    }
    lines.push(`  ${layer}/ (${count(dir)})`);
    for (const feature of subdirs(dir))
      lines.push(
        `    ${feature} (${count(path.join(dir, feature))}): ${subdirs(path.join(dir, feature)).join(' ') || '-'}`,
      );
  }
}

function workspaces({ lines }) {
  const others = packages().filter((dir) => dir !== ROOT);
  if (!others.length) return;
  const summary = others.map((dir) => {
    const pkg = packageJson(dir);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const shown = FRAMEWORKS.concat(['express', 'vitest', 'jest', 'eslint', 'prettier'])
      .filter((name) => deps[name])
      .map((name) => `${name} ${deps[name]}`);
    return `${toPosix(path.relative(ROOT, dir))} [${detectAdapter(dir).name}]: ${shown.slice(0, 5).join(', ') || `${Object.keys(deps).length} deps`}`;
  });
  lines.push(`packages: ${summary.join(' | ')}`);
}

function references({ lines }) {
  const found = referenceFiles();
  lines.push(
    `references: ${found.length ? found.map(({ file }) => file).join(', ') : 'none (offer `ckit map init` once)'}`,
  );
}

// Notes of the repository, then of this path, then the ones kept inside the project.
export function referenceDirs() {
  return [
    hasSharedConfig() ? sharedMapDir() : null,
    path.join(projectConfigDir(), 'map'),
    path.join(ROOT, '.claude', 'project-map'),
  ].filter(Boolean);
}

function referenceFiles() {
  return referenceDirs().flatMap((dir) => {
    try {
      return fs
        .readdirSync(dir)
        .filter((name) => name.endsWith('.md'))
        .sort()
        .map((name) => ({ dir, file: path.join(dir, name) }));
    } catch {
      return [];
    }
  });
}

function refs() {
  const found = referenceFiles();
  process.stdout.write(
    found.length
      ? `${found.map(({ file }) => file).join('\n')}\n`
      : 'no reference notes (run `ckit map init`)\n',
  );
  return 0;
}

// Notes live outside the repository unless --into-project; then .git/info/exclude keeps them local
// unless --track says the project wants them committed.
function init(rest) {
  const intoProject = rest.includes('--into-project');
  const shared = rest.includes('--shared');
  const track = rest.includes('--track');
  const force = rest.includes('--force');
  if (shared && intoProject) {
    process.stderr.write('ckit map: --shared and --into-project name two different places\n');
    return 2;
  }
  const dir = notesDir({ intoProject, shared });
  if (!dir) {
    process.stderr.write(`ckit map: ${ROOT} is in no git repository; --shared needs one\n`);
    return 1;
  }
  fs.mkdirSync(dir, { recursive: true });
  const name = path.basename(ROOT);
  const today = new Date().toISOString().slice(0, 10);
  const templates = {
    'overview.md': `# Project map: ${name}\n\nCreated by \`ckit map init\` on ${today}. Edit freely. ${intoProject && !track ? 'This folder is excluded from git (.git/info/exclude).' : intoProject ? 'This folder is part of the repository.' : 'This file lives outside the repository and is never published.'}\n\n## Architecture\n\n- Bootstrap, routing, state and layers: describe them here.\n\n## Where new code goes\n\n| Need | Location |\n| --- | --- |\n| Routed page or component | |\n| HTTP calls | |\n| Types | |\n| Needed by two or more features | |\n\n## Snapshot at init\n\n\`\`\`\n${snapshot().join('\n')}\n\`\`\`\n`,
    'catalogue.md': `# Catalogue\n\nReusable pieces to import instead of rewriting, and dead code not to copy.\n\n- \n`,
    'known-issues.md': `# Known issues\n\nVersion conflicts, tooling problems and their workarounds.\n\n- \n`,
  };
  const written = [];
  for (const file of NOTES) {
    const target = path.join(dir, file);
    if (fs.existsSync(target) && !force) continue;
    fs.writeFileSync(target, templates[file]);
    written.push(file);
  }
  if (intoProject && !track && IN_GIT) excludeFromGit('.claude/project-map/');
  process.stdout.write(
    `ckit map: ${written.length ? `wrote ${written.join(', ')}` : 'nothing written (files exist, use --force)'} in ${dir}\n`,
  );
  return 0;
}

// --shared is the folder every clone and worktree of the repository reads; null outside git.
function notesDir({ intoProject, shared }) {
  if (intoProject) return path.join(ROOT, '.claude', 'project-map');
  return shared ? sharedMapDir() : path.join(projectConfigDir(), 'map');
}

function excludeFromGit(pattern) {
  const file = path.join(ROOT, '.git', 'info', 'exclude');
  let current = '';
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    current = '';
  }
  if (current.split('\n').includes(pattern)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${current.endsWith('\n') || !current ? '' : '\n'}${pattern}\n`);
}

function subdirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules')
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function countFiles(dir, cache) {
  if (!cache.has(dir)) {
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      total += entry.isDirectory() ? countFiles(path.join(dir, entry.name), cache) : 1;
    }
    cache.set(dir, total);
  }
  return cache.get(dir);
}

// Minimal semver range check (^ ~ >= > <= < exact, x wildcards, ||, hyphen ranges).
export function satisfies(version, range) {
  if (
    !/^\d+\.\d+/.test(version) ||
    /^(link|file|git|github|https?|workspace|npm|catalog):|\//.test(range)
  )
    return true;
  return range.split('||').some((clause) => {
    const hyphen = /^\s*(\S+)\s+-\s+(\S+)\s*$/.exec(clause);
    const comparators = hyphen
      ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`]
      : clause.trim().split(/\s+/).filter(Boolean);
    return comparators.every((comparator) => matches(version, comparator));
  });
}

function matches(version, comparator) {
  const m =
    /^(\^|~|>=|<=|>|<|=)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-[\w.-]+)?$/.exec(
      comparator,
    );
  if (!m || /[xX*]/.test(m[2])) return true;
  const [, op = '', major, minor, patch] = m;
  const wildMinor = minor === undefined || /[xX*]/.test(minor);
  const wildPatch = wildMinor || patch === undefined || /[xX*]/.test(patch);
  const v = version.split('-')[0].split('.').map(Number);
  const floor = [Number(major), wildMinor ? 0 : Number(minor), wildPatch ? 0 : Number(patch)];
  const cmp = compare(v, floor);
  const depth = wildMinor ? 1 : wildPatch ? 2 : 3;
  const cmpPartial = compare(v.slice(0, depth), floor.slice(0, depth));
  switch (op) {
    case '^':
      if (cmp < 0) return false;
      if (floor[0] > 0 || wildMinor) return v[0] === floor[0];
      return floor[1] > 0 || wildPatch
        ? v[0] === 0 && v[1] === floor[1]
        : v[0] === 0 && v[1] === 0 && v[2] === floor[2];
    case '~':
      return cmp >= 0 && v[0] === floor[0] && (wildMinor || v[1] === floor[1]);
    case '>=':
      return cmp >= 0;
    case '>':
      return cmpPartial > 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmpPartial <= 0;
    default:
      return cmpPartial === 0;
  }
}

function compare(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

function read(rel) {
  try {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
  } catch {
    return null;
  }
}
