// Layered configuration: defaults → adapter defaults → user config files → environment toggles.
import fs from 'node:fs';
import path from 'node:path';
import { hasSharedConfig, sharedConfigFile } from './repository.mjs';
import { CONFIG_DIR, projectConfigFile, ROOT } from './root.mjs';

export const DEFAULTS = {
  adapter: 'auto',
  src: {
    include: ['src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    exclude: [
      '**/*.spec.*',
      '**/*.test.*',
      '**/*.stories.*',
      '**/*.d.ts',
      '**/*.gen.ts',
      '**/node_modules/**',
    ],
  },
  size: { limit: 800, include: null, exclude: null },
  comments: {
    english: true,
    maxLines: 2,
    extensions: [
      '.ts',
      '.tsx',
      '.mts',
      '.cts',
      '.js',
      '.jsx',
      '.mjs',
      '.cjs',
      '.html',
      '.scss',
      '.css',
    ],
  },
  prettier: { enabled: 'auto' },
  lint: { enabled: 'auto' },
  i18n: { enabled: 'auto', files: [], languages: [], reference: 'en' },
  typecheck: { enabled: 'auto', tsconfig: null, before: null },
  tests: {
    runner: 'auto',
    command: null,
    specMap: {},
    specSuffixes: [
      '.spec.ts',
      '.spec.tsx',
      '.test.ts',
      '.test.tsx',
      '.test.js',
      '.test.jsx',
      '.spec.js',
    ],
    browser: 'ChromeHeadless',
  },
  build: { command: 'auto' },
  // The whole repository: sources also live in backend/src, apps/*/src or at the top level.
  reuse: {
    roots: ['.'],
    include: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    exclude: null,
    featureRoot: null,
    fileOrder: [],
    fileRoles: {},
  },
  map: { keyPackages: [], integrationBranch: null },
  memoryGuard: {
    enabled: 'auto',
    floorMB: null,
    budgets: {},
    reserve: 'measured',
    swapCredit: 'auto',
    requeue: 1,
    hopelessWaitSeconds: 60,
    idleSeconds: { serve: 900, chrome: 300 },
  },
  policy: {
    git: 'working-branches',
    protectedBranches: [],
    gitRequestWords: [],
    installs: 'ask',
    protectedDirs: [],
    otherCheckoutPorts: 'deny',
    otherCheckouts: 'ignore',
    // What a commit of Claude may say and hold; see git-rules-commit.mjs.
    agentAttribution: 'deny',
    commitMessage: 'auto',
    publicHosts: ['github.com'],
    leaks: 'ask',
    privateWords: [],
  },
  subagentContext: { files: ['AGENTS.md', 'CLAUDE.local.md'] },
  langPolicy: { enabled: true, file: null },
  // The last four are the user's own choices; unset, the hook says nothing about them.
  speedPolicy: {
    enabled: true,
    effortNote: true,
    planEffort: null,
    exploreModel: null,
    buildModel: null,
    clearContextTokens: null,
  },
  // Sessions that run on their own take turns in one directory; `release` says when a turn ends.
  sessionQueue: {
    enabled: true,
    release: 'pushed',
    modes: ['acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'],
    waitMinutes: 45,
    sideBySide: 2,
  },
  // What `ckit cache clean` may remove, and after how many days without use a leftover counts
  // as unused. A value below the floor of a group (1 day, plugins 14) is raised to it.
  cache: {
    configDirs: [],
    keepVersions: 1,
    unusedDays: {
      'claude-versions': 1,
      'claude-plugins': 14,
      'claude-logs': 30,
      'chrome-headless': 1,
      npx: 30,
    },
    clean: ['claude-versions', 'claude-plugins', 'claude-logs', 'chrome-headless', 'npx'],
  },
};

export const GIT_MODES = ['readonly', 'working-branches', 'allow'];
// A value nobody defined is read as the strictest mode: a typing error must not open git up.
export const gitMode = (value) => (GIT_MODES.includes(value) ? value : 'readonly');

export const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// Objects merge key by key; arrays and scalars replace. Later sources win.
export function deepMerge(...sources) {
  const result = {};
  for (const source of sources) {
    if (!isPlainObject(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      result[key] =
        isPlainObject(value) && isPlainObject(result[key])
          ? deepMerge(result[key], value)
          : isPlainObject(value)
            ? deepMerge(value)
            : value;
    }
  }
  return result;
}

export function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return error.code === 'ENOENT' ? null : { __error: error.message };
  }
}

// The file of the repository comes before the file of this path, so one checkout can still differ.
export function configLayers({ root = ROOT, env = process.env } = {}) {
  const files = [
    path.join(CONFIG_DIR, 'config.json'),
    hasSharedConfig() ? sharedConfigFile(root) : null,
    projectConfigFile(root),
    path.join(root, '.claude', 'claude-kit.json'),
    env.CLAUDE_KIT_CONFIG,
  ].filter(Boolean);
  return files.map((file) => {
    const value = readJsonOrNull(file);
    return value && value.__error
      ? { file, value: null, error: value.__error }
      : { file, value, error: null };
  });
}

export function envOverrides(env = process.env) {
  const overrides = {};
  if (env.CLAUDE_KIT_MEMORY_GUARD === 'off') overrides.memoryGuard = { enabled: false };
  if (env.CLAUDE_KIT_MEMORY_GUARD === 'enforce') overrides.memoryGuard = { enabled: 'enforce' };
  if (env.CLAUDE_KIT_LANG_POLICY === 'off') overrides.langPolicy = { enabled: false };
  if (env.CLAUDE_KIT_SPEED_POLICY === 'off') overrides.speedPolicy = { enabled: false };
  if (env.CLAUDE_KIT_SESSION_QUEUE === 'off') overrides.sessionQueue = { enabled: false };
  if (env.CLAUDE_KIT_GIT_POLICY) overrides.policy = { git: env.CLAUDE_KIT_GIT_POLICY };
  if (env.CLAUDE_KIT_INSTALL_POLICY)
    overrides.policy = { ...overrides.policy, installs: env.CLAUDE_KIT_INSTALL_POLICY };
  if (env.CLAUDE_KIT_ADAPTER) overrides.adapter = env.CLAUDE_KIT_ADAPTER;
  return overrides;
}

// Lists whose entries add up over the layers, where any other list is replaced by a later layer:
// a branch protected for every project must not drop out because one repository adds its own.
const ADDED_UP = ['protectedBranches', 'gitRequestWords', 'privateWords'];
const strings = (value) =>
  Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];

export function loadConfig({ root = ROOT, env = process.env, adapterDefaults = {} } = {}) {
  const layers = configLayers({ root, env })
    .map((layer) => layer.value)
    .filter(Boolean);
  const sources = [DEFAULTS, adapterDefaults, ...layers, envOverrides(env)];
  const config = deepMerge(...sources);
  if (isPlainObject(config.policy))
    for (const key of ADDED_UP)
      config.policy[key] = sources.flatMap((source) => strings(source?.policy?.[key]));
  return config;
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}
