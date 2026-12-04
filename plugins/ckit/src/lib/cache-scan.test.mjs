// Run: node --test src/lib/cache-scan.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import {
  age,
  cleanUp,
  dir,
  DOMAIN,
  ENV,
  file,
  home,
  HOST,
  places,
  PLATFORM,
  rowsOf,
  seen,
} from './cache-fixture.mjs';

const { snapshot } = await import('./cache-procs.mjs');
const {
  candidates,
  CATEGORY_IDS,
  floorOf,
  GROUPS,
  makeContext,
  refusal,
  scan,
  survey,
  tally,
  thresholds,
} = await import('./cache-scan.mjs');
const { DEFAULTS } = await import('./config.mjs');
const { hasProc } = await import('./procfs.mjs');

const NOW = Date.now();
const UID = process.getuid();

after(cleanUp);
beforeEach(() => {
  for (const target of [home, ENV.CLAUDE_KIT_STATE_DIR])
    fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(home);
});

const ctxOf = ({ rows = rowsOf(), proc = hasProc(), lsof = seen(), ...options } = {}) =>
  makeContext({
    env: { ...process.env },
    cache: {},
    now: NOW,
    host: HOST,
    platform: PLATFORM,
    domain: DOMAIN,
    readsNoted: () => true,
    snap: snapshot({ rows, proc, lsof }),
    ...options,
  });
const NEVER = { marker: () => false, release: '6.8.0-generic' };

function leftovers() {
  for (const name of ['scoped_dirAAAAAA', 'scoped_dirBBBBBB']) {
    file(path.join(places.chromeConfig, name, 'Default', 'Cookies'), 'c'.repeat(3000));
    file(path.join(places.chromeCache, name, 'Cache', 'data_0'), 'd'.repeat(5000));
  }
  age(places.chromeConfig, 3, NOW);
  age(places.chromeCache, 3, NOW);
  age(path.join(places.chromeConfig, 'scoped_dirBBBBBB'), 0.2, NOW);
  const logs = path.join(places.logs, '-srv-project', 'mcp-logs-server');
  age(file(path.join(logs, '2026-09-01T10-20-30-456Z.jsonl'), 'y'.repeat(900)), 60, NOW);
  age(file(path.join(logs, '2026-11-30T10-20-30-456Z.jsonl'), 'y'.repeat(900)), 2, NOW);
}

describe('thresholds', () => {
  test('the defaults are the documented ones', () => {
    const found = thresholds(DEFAULTS.cache);
    assert.deepEqual(found.days, {
      'claude-versions': 1,
      'claude-plugins': 14,
      'claude-logs': 30,
      'chrome-headless': 1,
      npx: 30,
    });
    assert.equal(found.keepVersions, 1);
    assert.deepEqual(found.clean, CATEGORY_IDS);
    assert.deepEqual(thresholds(undefined), found);
    assert.deepEqual(thresholds({ unusedDays: 'soon', clean: 'all', keepVersions: 0 }), found);
  });

  test('a setting replaces one number, and nothing gets below the floor of its group', () => {
    const cache = { unusedDays: { npx: 90, 'claude-plugins': 3, 'chrome-headless': 0.5 } };
    const found = thresholds({ ...cache, 'claude-logs': -1, keepVersions: 3 });
    assert.equal(found.days.npx, 90);
    assert.equal(found.days['claude-plugins'], 14);
    assert.equal(found.days['chrome-headless'], 1);
    assert.equal(found.keepVersions, 3);
    assert.deepEqual([floorOf('claude-plugins'), floorOf('npx')], [14, 1]);
  });

  test('--older sets one number for every group, above the floor', () => {
    assert.deepEqual(
      Object.values(thresholds(DEFAULTS.cache, { older: 60 }).days),
      [60, 60, 60, 60, 60],
    );
    assert.deepEqual(
      Object.values(thresholds(DEFAULTS.cache, { older: 2 }).days),
      [2, 14, 2, 2, 2],
    );
  });

  test('the groups to clean come from the setting, or from --only for one run', () => {
    assert.deepEqual(thresholds({ clean: ['npx', 'unknown', 'claude-logs'] }).clean, [
      'claude-logs',
      'npx',
    ]);
    assert.deepEqual(thresholds({ clean: ['npx'] }, { only: ['chrome-headless'] }).clean, [
      'chrome-headless',
    ]);
    assert.deepEqual(thresholds({ clean: [] }).clean, []);
  });

  test('every group has a title, a unit and a rule to print', () => {
    assert.deepEqual(CATEGORY_IDS, DEFAULTS.cache.clean);
    const { groups } = scan(ctxOf(), { refused: null });
    for (const found of groups) {
      assert.match(found.rule, /^unused = /);
      assert.equal(found.unit.length, 2);
      assert.ok(found.title);
    }
    assert.equal(groups.length, GROUPS.length);
  });
});

describe('makeContext', () => {
  test('every place lies in the home directory of this user', () => {
    const ctx = ctxOf();
    assert.equal(ctx.home, home);
    assert.deepEqual(ctx.guard, { home, uid: UID });
    assert.equal(ctx.paths.versions, places.versions);
    assert.equal(ctx.paths.npx, places.npx);
    assert.deepEqual(ctx.paths.chrome, [places.chromeConfig, places.chromeCache]);
    assert.equal(ctx.host, HOST);
    assert.equal(fs.existsSync(path.join(ctx.self, '.claude-plugin', 'plugin.json')), true);
  });

  test('config directories come from the home folder and from the setting', () => {
    dir(places.config);
    dir(home, '.claude-work', 'projects');
    const extra = dir(home, 'elsewhere', 'claude');
    const found = ctxOf({ cache: { configDirs: [extra, '~/.claude-none'] } }).dirs;
    assert.deepEqual(
      found.map((entry) => path.relative(home, entry.dir)),
      ['.claude', '.claude-work', 'elsewhere/claude'],
    );
  });
});

describe('refusal', () => {
  const env = (extra) => ({ env: { ...process.env, ...extra } });

  test('an ordinary session of this user is not refused', () => {
    assert.equal(refusal(ctxOf(), NEVER), null);
  });

  test('root, another owner of the home directory and Windows are refused', () => {
    const ctx = ctxOf();
    assert.match(refusal({ ...ctx, uid: 0 }, NEVER), /as root/);
    assert.match(refusal({ ...ctx, uid: null }, NEVER), /which user/);
    assert.match(refusal({ ...ctx, uid: UID + 1 }, NEVER), /belongs to another user/);
    assert.match(refusal({ ...ctx, platform: 'win32' }, NEVER), /Windows/);
  });

  test('a sandbox, a container and WSL are refused', () => {
    assert.match(refusal(ctxOf(env({ IS_SANDBOX: '1' })), NEVER), /sandbox/);
    assert.match(refusal(ctxOf(env({ CLAUDE_CODE_BUBBLEWRAP: 'true' })), NEVER), /sandbox/);
    assert.equal(refusal(ctxOf(env({ IS_SANDBOX: '0' })), NEVER), null);
    assert.match(refusal(ctxOf(env({ container: 'podman' })), NEVER), /container/);
    const docker = { ...NEVER, marker: (name) => name === '/.dockerenv' };
    assert.match(refusal(ctxOf(), docker), /container/);
    assert.match(refusal(ctxOf(env({ WSL_DISTRO_NAME: 'Ubuntu' })), NEVER), /WSL/);
    const wsl = { ...NEVER, release: '5.15.153.1-microsoft-standard-WSL2' };
    assert.match(refusal(ctxOf(), wsl), /WSL/);
  });

  test('a process list that does not show this command is refused', () => {
    const blind = rowsOf().filter((row) => row.pid !== process.pid);
    assert.match(refusal(ctxOf({ rows: blind }), NEVER), /does not show this command/);
    assert.match(refusal(ctxOf({ rows: null }), NEVER), /could not be read/);
    assert.match(refusal(ctxOf(env({ CLAUDE_PID: '4194000' })), NEVER), /does not show/);
  });
});

describe('scan', () => {
  test('the groups come in a fixed order, each item with its verdict', () => {
    leftovers();
    const { refused, groups } = scan(ctxOf(), { refused: null });
    assert.equal(refused, null);
    assert.deepEqual(
      groups.map((found) => found.category),
      CATEGORY_IDS,
    );
    const chrome = groups.find((found) => found.category === 'chrome-headless');
    assert.deepEqual(
      chrome.items.map((item) => [item.label, item.verdict]),
      [
        ['scoped_dirAAAAAA (profile)', 'clean'],
        ['scoped_dirAAAAAA (cache)', 'clean'],
        ['scoped_dirBBBBBB (profile)', 'skip'],
        ['scoped_dirBBBBBB (cache)', 'skip'],
      ],
    );
    assert.deepEqual([chrome.title, chrome.selected], ['headless Chrome profiles', true]);
    const can = candidates(groups);
    assert.equal(can.length, 3);
    const sum = tally(can);
    assert.deepEqual(
      sum.parts.map((part) => [part.category, part.items]),
      [
        ['claude-logs', 1],
        ['chrome-headless', 2],
      ],
    );
    assert.equal(sum.items, 3);
    assert.equal(sum.bytes, sum.parts[0].bytes + sum.parts[1].bytes);
    assert.ok(sum.bytes >= 8900);
  });

  test('a group this run was not asked to clean is measured, and gives no candidate', () => {
    leftovers();
    const { groups } = scan(ctxOf({ only: ['claude-logs'] }), { refused: null });
    assert.deepEqual(
      groups.filter((found) => found.selected).map((found) => found.category),
      ['claude-logs'],
    );
    assert.deepEqual(
      candidates(groups).map((item) => item.category),
      ['claude-logs'],
    );
    const fewer = scan(ctxOf(), { only: ['npx', 'claude-logs'], refused: null }).groups;
    assert.deepEqual(
      fewer.map((found) => found.category),
      ['claude-logs', 'npx'],
    );
  });

  test('a place that is refused blocks every group and still measures', () => {
    leftovers();
    const { refused, groups } = scan(ctxOf(), { refused: 'this command runs in a container' });
    assert.match(refused, /container/);
    assert.deepEqual(candidates(groups), []);
    const chrome = groups.find((found) => found.category === 'chrome-headless');
    assert.equal(chrome.blocked, 'this command runs in a container');
    assert.equal(chrome.items.length, 4);
    assert.ok(chrome.items.every((item) => item.code === 'recent' || item.code === 'unknown'));
  });

  test('the real check of the place runs when none is given', () => {
    const ctx = ctxOf();
    assert.equal(scan(ctx).refused, refusal(ctx));
  });

  test('a rule that fails stops its own group only', () => {
    leftovers();
    const ctx = ctxOf();
    ctx.paths = { ...ctx.paths, chrome: null };
    const { groups } = scan(ctx, { refused: null });
    const chrome = groups.find((found) => found.category === 'chrome-headless');
    assert.match(chrome.blocked, /^ckit could not read it/);
    assert.deepEqual(chrome.items, []);
    assert.equal(candidates(groups).length, 1);
  });

  test('nothing on the machine gives five empty groups', () => {
    const { groups } = scan(ctxOf(), { refused: null });
    assert.deepEqual(
      groups.map((found) => [found.items.length, found.blocked]),
      Array(5).fill([0, null]),
    );
    assert.deepEqual(tally([]), { items: 0, bytes: 0, parts: [] });
  });
});

describe('survey', () => {
  test('what is never removed is measured: config directories, temp files, agents, ckit', () => {
    file(path.join(places.config, 'projects', '-srv-p', 'a.jsonl'), 't'.repeat(9000));
    file(path.join(places.config, 'settings.json'), { cleanupPeriodDays: 45 });
    file(path.join(home, '.gemini', 'antigravity-cli', 'x'), 'a'.repeat(100));
    file(path.join(ENV.CLAUDE_KIT_STATE_DIR, 'x.json'), '{}');
    dir(home, '.npm', '_cacache');
    const ctx = ctxOf();
    const found = survey(ctx);
    assert.ok(found.disk.total >= found.disk.free && found.disk.free > 0);
    assert.equal(found.configs.length, 1);
    assert.deepEqual(
      [found.configs[0].dir, found.configs[0].sessions, found.configs[0].retentionDays],
      [places.config, 0, 45],
    );
    assert.ok(found.configs[0].parts.projects >= 9000);
    assert.equal(found.agents.length, 1);
    assert.equal(found.kit.length, 1);
    assert.equal(found.packages, null);
    assert.deepEqual(
      survey(ctx, { all: true }).packages.map((row) => row.label),
      ['npm cache'],
    );
  });
});
