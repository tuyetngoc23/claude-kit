// Run: node --test src/lib/repository.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-repository-')));

function checkout(name, origin) {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, 'packages', 'web'), { recursive: true });
  spawnSync('git', ['init', '-q', '-b', 'main', dir]);
  if (origin) spawnSync('git', ['-C', dir, 'config', 'remote.origin.url', origin]);
  return dir;
}

const main = checkout('main', 'git@example.com:team/app.git');
const clone = checkout('v2', 'https://example.com/team/app');
const other = checkout('api', 'https://example.com/team/api');
const solo = checkout('solo');
process.env.CLAUDE_KIT_ROOT = main;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const repository = await import('./repository.mjs');
const { configLayers, DEFAULTS, loadConfig, writeJson } = await import('./config.mjs');
const { projectConfigFile, shortHash } = await import('./root.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

const NAME = 'remote:example.com/team/app';
// Written out on purpose: a change of the name or the hash would orphan the files users have.
const HASH = '3e38f6e889b5';
const answers =
  (values) =>
  (dir, [command]) =>
    values[command];

describe('repositoryId', () => {
  test('one remote has one name, however it is written', () => {
    const urls = [
      'git@example.com:team/app.git',
      'https://example.com/team/app',
      'https://user@example.com/team/app.git/',
      'ssh://git@example.com/Team/App.git',
    ];
    for (const url of urls)
      assert.equal(repository.repositoryId('x', answers({ config: url })), NAME, url);
    assert.notEqual(
      repository.repositoryId('x', answers({ config: 'https://example.com/team/api' })),
      NAME,
    );
  });

  test('without a remote the git directory names it, when git gives a real path', () => {
    const local = (store) =>
      repository.repositoryId('x', answers({ config: null, 'rev-parse': store }));
    assert.equal(local('/r/.git'), 'local:/r/.git');
    assert.equal(local('--path-format=absolute\n.git'), null);
    assert.equal(local(null), null);
  });

  test('a git that does not answer names nothing, and is not asked again', () => {
    const asked = [];
    const silent = (dir, [command]) => void asked.push(command);
    assert.equal(repository.repositoryId('x', silent), null);
    assert.deepEqual(asked, ['config']);
  });
});

describe('the config a repository shares', () => {
  const general = path.join(base, 'config', 'config.json');
  const inside = (root) => path.join(root, '.claude', 'claude-kit.json');
  const files = (root) => configLayers({ root, env: {} }).map((layer) => layer.file);
  const load = (root) => loadConfig({ root, env: {} });
  const web = path.join(main, 'packages', 'web');

  test('two clones have one key; another repository and a package below the top do not', () => {
    assert.equal(repository.repositoryKey(main), NAME);
    assert.equal(repository.repositoryKey(clone), NAME);
    assert.equal(repository.repositoryKey(other), 'remote:example.com/team/api');
    assert.equal(repository.repositoryKey(web), `${NAME}#packages/web`);
    assert.match(repository.repositoryKey(solo), /^local:.*solo\/\.git$/);
    assert.equal(repository.repositoryKey(base), null);
  });

  test('the key decides the file and the notes folder', () => {
    assert.equal(shortHash(NAME), HASH);
    const repos = path.join(base, 'config', 'repos');
    assert.equal(repository.sharedConfigFile(main), path.join(repos, `${HASH}.json`));
    assert.equal(repository.sharedConfigFile(clone), repository.sharedConfigFile(main));
    assert.equal(repository.sharedMapDir(clone), path.join(repos, HASH, 'map'));
    assert.notEqual(repository.sharedConfigFile(web), repository.sharedConfigFile(main));
    assert.equal(repository.sharedConfigFile(base), null);
    assert.equal(repository.sharedMapDir(base), null);
  });

  test('nothing is added until a shared config exists', () => {
    assert.equal(repository.hasSharedConfig(), false);
    assert.deepEqual(files(main), [general, projectConfigFile(main), inside(main)]);
  });

  test('every clone reads the shared file, and the file of one path still wins there', () => {
    const shared = repository.sharedConfigFile(main);
    writeJson(shared, { map: { integrationBranch: 'trunk' }, policy: { git: 'allow' } });
    writeJson(projectConfigFile(clone), { map: { integrationBranch: 'next' } });
    assert.deepEqual(files(main), [general, shared, projectConfigFile(main), inside(main)]);
    assert.deepEqual(files(base), [general, projectConfigFile(base), inside(base)]);
    assert.equal(load(main).map.integrationBranch, 'trunk');
    assert.equal(load(clone).map.integrationBranch, 'next');
    assert.equal(load(clone).policy.git, 'allow');
    for (const root of [other, solo, web, base])
      assert.equal(load(root).policy.git, DEFAULTS.policy.git, root);
  });
});
