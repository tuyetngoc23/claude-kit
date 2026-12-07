// Run: node --test src/lib/config.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-config-')));
const rootDir = path.join(base, 'root');
const configDir = path.join(base, 'config');
fs.mkdirSync(path.join(rootDir, '.claude'), { recursive: true });
fs.mkdirSync(path.join(configDir, 'projects'), { recursive: true });
process.env.CLAUDE_KIT_ROOT = rootDir;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = configDir;
const { projectHash, ROOT } = await import('./root.mjs');
const config = await import('./config.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

const write = (file, value) =>
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));

describe('config', () => {
  test('deepMerge merges objects and replaces arrays and scalars', () => {
    assert.deepEqual(
      config.deepMerge(
        { a: { b: 1, c: [1], d: 'x' } },
        { a: { c: [2], d: null, e: 2 } },
        undefined,
      ),
      {
        a: { b: 1, c: [2], d: null, e: 2 },
      },
    );
    const defaults = { size: { limit: 800 } };
    config.deepMerge(defaults, { size: { limit: 1 } });
    assert.equal(defaults.size.limit, 800);
  });

  test('defaults alone give the documented values', () => {
    const value = config.loadConfig({ env: {} });
    assert.equal(value.adapter, 'auto');
    assert.equal(value.size.limit, 800);
    assert.equal(value.policy.git, 'working-branches');
    assert.deepEqual(value.policy.protectedBranches, []);
    assert.deepEqual(value.policy.gitRequestWords, []);
    assert.equal(value.policy.installs, 'ask');
    assert.equal(value.memoryGuard.enabled, 'auto');
    assert.deepEqual(value.subagentContext.files, ['AGENTS.md', 'CLAUDE.local.md']);
    assert.deepEqual(value.speedPolicy, {
      enabled: true,
      effortNote: true,
      planEffort: null,
      exploreModel: null,
      buildModel: null,
      clearContextTokens: null,
    });
    assert.deepEqual(value.sessionQueue, {
      enabled: true,
      release: 'pushed',
      modes: ['acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'],
      waitMinutes: 45,
      sideBySide: 2,
    });
    assert.deepEqual(value.cache, {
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
    });
  });

  test('one cache threshold can be set without the others, and the list to clean is replaced', () => {
    const extra = path.join(base, 'cache.json');
    write(extra, { cache: { unusedDays: { npx: 90 }, clean: ['npx'] } });
    const value = config.loadConfig({ env: { CLAUDE_KIT_CONFIG: extra } }).cache;
    assert.equal(value.unusedDays.npx, 90);
    assert.equal(value.unusedDays['claude-plugins'], 14);
    assert.deepEqual(value.clean, ['npx']);
    assert.equal(value.keepVersions, 1);
  });

  test('layers apply in order: config.json, project file, in-repo file, CLAUDE_KIT_CONFIG, env', () => {
    write(path.join(configDir, 'config.json'), { size: { limit: 500 }, policy: { git: 'allow' } });
    write(path.join(configDir, 'projects', `${projectHash()}.json`), {
      lint: { enabled: false },
      size: { limit: 400 },
    });
    write(path.join(ROOT, '.claude', 'claude-kit.json'), { i18n: { files: ['x/{lang}.json'] } });
    const extra = path.join(base, 'extra.json');
    write(extra, { tests: { runner: 'jest' } });
    const value = config.loadConfig({
      env: { CLAUDE_KIT_CONFIG: extra, CLAUDE_KIT_GIT_POLICY: 'readonly' },
    });
    assert.equal(value.size.limit, 400);
    assert.equal(value.lint.enabled, false);
    assert.deepEqual(value.i18n.files, ['x/{lang}.json']);
    assert.equal(value.tests.runner, 'jest');
    assert.equal(value.policy.git, 'readonly');
    const layers = config.configLayers({ env: { CLAUDE_KIT_CONFIG: extra } });
    assert.deepEqual(
      layers.map((layer) => layer.file),
      [
        path.join(configDir, 'config.json'),
        path.join(configDir, 'projects', `${projectHash()}.json`),
        path.join(ROOT, '.claude', 'claude-kit.json'),
        extra,
      ],
    );
  });

  test('adapter defaults sit below every file layer', () => {
    const value = config.loadConfig({
      env: {},
      adapterDefaults: { size: { limit: 300 }, reuse: { featureRoot: 'src/features' } },
    });
    assert.equal(value.size.limit, 400);
    assert.equal(value.reuse.featureRoot, 'src/features');
  });

  test('environment switches', () => {
    assert.equal(
      config.loadConfig({ env: { CLAUDE_KIT_MEMORY_GUARD: 'off' } }).memoryGuard.enabled,
      false,
    );
    assert.equal(
      config.loadConfig({ env: { CLAUDE_KIT_MEMORY_GUARD: 'enforce' } }).memoryGuard.enabled,
      'enforce',
    );
    assert.equal(
      config.loadConfig({ env: { CLAUDE_KIT_LANG_POLICY: 'off' } }).langPolicy.enabled,
      false,
    );
    assert.deepEqual(config.loadConfig({ env: { CLAUDE_KIT_SPEED_POLICY: 'off' } }).speedPolicy, {
      enabled: false,
      effortNote: true,
      planEffort: null,
      exploreModel: null,
      buildModel: null,
      clearContextTokens: null,
    });
    const queueOff = config.loadConfig({ env: { CLAUDE_KIT_SESSION_QUEUE: 'off' } }).sessionQueue;
    assert.equal(queueOff.enabled, false);
    assert.equal(queueOff.release, 'pushed');
    assert.equal(config.loadConfig({ env: { CLAUDE_KIT_ADAPTER: 'vite' } }).adapter, 'vite');
  });

  test('the git and install switches do not overwrite each other', () => {
    assert.deepEqual(config.envOverrides({ CLAUDE_KIT_INSTALL_POLICY: 'allow' }), {
      policy: { installs: 'allow' },
    });
    const both = config.loadConfig({
      env: { CLAUDE_KIT_GIT_POLICY: 'readonly', CLAUDE_KIT_INSTALL_POLICY: 'allow' },
    });
    assert.equal(both.policy.git, 'readonly');
    assert.equal(both.policy.installs, 'allow');
    assert.deepEqual(both.policy.protectedDirs, []);
    const one = config.loadConfig({ env: { CLAUDE_KIT_GIT_POLICY: 'readonly' } });
    assert.equal(one.policy.installs, 'ask');
  });

  test('protected branches and request words add up over the layers, other lists are replaced', () => {
    const lower = path.join(base, 'lower.json');
    const upper = path.join(rootDir, '.claude', 'claude-kit.json');
    const kept = fs.readFileSync(upper, 'utf8');
    const first = { protectedBranches: ['hotfix/*'], gitRequestWords: ['ship'] };
    const second = { protectedBranches: ['qa', '!hotfix/*', 7], gitRequestWords: ['land'] };
    write(upper, { policy: { ...first, protectedDirs: ['a'] } });
    write(lower, { policy: { ...second, protectedDirs: ['b'] } });
    try {
      const { policy } = config.loadConfig({ env: { CLAUDE_KIT_CONFIG: lower } });
      assert.deepEqual(policy.protectedBranches, ['hotfix/*', 'qa', '!hotfix/*']);
      assert.deepEqual(policy.gitRequestWords, ['ship', 'land']);
      assert.deepEqual(policy.protectedDirs, ['b']);
      // A layer that empties `policy` is the user's mistake to find, not a reason to fail.
      write(lower, { policy: null });
      assert.equal(config.loadConfig({ env: { CLAUDE_KIT_CONFIG: lower } }).policy, null);
    } finally {
      write(upper, kept);
    }
    assert.deepEqual(config.loadConfig({ env: {} }).policy.protectedBranches, []);
  });

  test('a broken layer is reported and skipped', () => {
    const broken = path.join(base, 'broken.json');
    write(broken, '{ not json');
    const layer = config.configLayers({ env: { CLAUDE_KIT_CONFIG: broken } }).at(-1);
    assert.equal(layer.value, null);
    assert.ok(layer.error);
    assert.equal(config.loadConfig({ env: { CLAUDE_KIT_CONFIG: broken } }).size.limit, 400);
  });
});
