// Run: node --test src/cli/installs.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-installs-cli-')));
const state = path.join(base, 'state');
const installs = path.join(state, 'installs');
const toolbox = path.join(installs, 'toolbox');
const home = path.join(base, 'home');
const cache = path.join(home, 'npm-cache');
const fakeBin = path.join(base, 'bin');
const log = path.join(base, 'calls.jsonl');
const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
const SESSION = 'cli-session-0001';
const OTHER = 'cli-session-0002';
const WHY = ['--why', 'the fixture run needs it once'];

// Stands in for npm: logs the call, installs a stub package and, like npm, deletes whatever
// neither the lockfile nor the command line names.
function fakeNpm() {
  const fs = require('node:fs');
  const path = require('node:path');
  const argv = process.argv.slice(2);
  fs.appendFileSync(
    process.env.FAKE_LOG,
    `${JSON.stringify({ tool: 'npm', argv, cwd: process.cwd() })}\n`,
  );
  if (process.env.FAKE_NPM_EXIT) process.exit(Number(process.env.FAKE_NPM_EXIT));
  const [verb, ...rest] = argv;
  const flags = {};
  const specs = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--prefix' || rest[i] === '--cache') flags[rest[i]] = rest[++i];
    else if (rest[i].startsWith('-')) flags[rest[i]] = true;
    else specs.push(rest[i]);
  }
  const dir = flags['--prefix'] ?? process.cwd();
  const modules = path.join(dir, 'node_modules');
  const read = (file, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  };
  const write = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  const nameOf = (spec) => spec.replace(/(?!^)@.*$/, '');
  const keyOf = (spec) => `node_modules/${nameOf(spec)}`;
  const lock = read(path.join(dir, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: { '': {} },
  });
  const hidden = read(path.join(modules, '.package-lock.json'), { packages: {} });
  const pkg = read(path.join(dir, 'package.json'), {});
  const saving = !flags['--no-save'];
  const field = flags['--save-dev'] ? 'devDependencies' : 'dependencies';
  if (flags['--cache']) {
    fs.mkdirSync(path.join(flags['--cache'], '_cacache'), { recursive: true });
    fs.writeFileSync(path.join(flags['--cache'], '_cacache', 'blob'), 'x'.repeat(4096));
  }
  const installing = verb === 'install' ? specs : [];
  for (const spec of installing) {
    const name = nameOf(spec);
    const version = spec.slice(name.length + 1) || '1.0.0';
    fs.mkdirSync(path.join(modules, name), { recursive: true });
    fs.writeFileSync(path.join(modules, name, 'package.json'), JSON.stringify({ name, version }));
    fs.mkdirSync(path.join(modules, '.bin'), { recursive: true });
    fs.writeFileSync(path.join(modules, '.bin', name), '');
    hidden.packages[keyOf(spec)] = { version };
    if (saving) {
      lock.packages[keyOf(spec)] = { version };
      pkg[field] = { ...pkg[field], [name]: version };
    }
  }
  if (verb === 'uninstall' && saving)
    for (const spec of specs) {
      delete lock.packages[keyOf(spec)];
      delete pkg.dependencies?.[nameOf(spec)];
    }
  const removing = new Set(verb === 'uninstall' ? specs.map(keyOf) : []);
  const staying = new Set([...Object.keys(lock.packages), ...installing.map(keyOf)]);
  for (const key of Object.keys(hidden.packages)) {
    if (staying.has(key) && !removing.has(key)) continue;
    fs.rmSync(path.join(dir, key), { recursive: true, force: true });
    fs.rmSync(path.join(modules, '.bin', path.basename(key)), { force: true });
    delete hidden.packages[key];
  }
  fs.mkdirSync(modules, { recursive: true });
  write(path.join(modules, '.package-lock.json'), hidden);
  if (!saving) return;
  write(path.join(dir, 'package-lock.json'), lock);
  write(path.join(dir, 'package.json'), pkg);
}

// Stands in for pnpm, which has no --no-save: it rewrites package.json (in its own formatting) and
// pnpm-lock.yaml, and on removal only unlinks the package: the copy in .pnpm stays as a cache.
function fakePnpm() {
  const fs = require('node:fs');
  const path = require('node:path');
  const argv = process.argv.slice(2);
  const dir = process.cwd();
  fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ tool: 'pnpm', argv, cwd: dir })}\n`);
  const [verb, ...rest] = argv;
  const modules = path.join(dir, 'node_modules');
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  let lock = fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'), 'utf8');
  for (const spec of rest.filter((word) => !word.startsWith('-'))) {
    const name = spec.replace(/(?!^)@.*$/, '');
    if (verb === 'add') {
      const version = spec.slice(name.length + 1) || '1.0.0';
      fs.mkdirSync(path.join(modules, name), { recursive: true });
      fs.writeFileSync(path.join(modules, name, 'package.json'), JSON.stringify({ name, version }));
      fs.mkdirSync(path.join(modules, '.pnpm', `${name}@${version}`), { recursive: true });
      fs.writeFileSync(path.join(modules, '.pnpm', `${name}@${version}`, 'blob'), 'x'.repeat(8192));
      pkg.devDependencies = { ...pkg.devDependencies, [name]: `^${version}` };
      lock += `  ${name}@${version}: {}\n`;
    } else {
      fs.rmSync(path.join(modules, name), { recursive: true, force: true });
      delete pkg.devDependencies[name];
      lock = lock.replace(new RegExp(`^  ${name}@.*\\n`, 'm'), '');
    }
  }
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), lock);
  fs.copyFileSync(path.join(dir, 'pnpm-lock.yaml'), path.join(modules, '.pnpm', 'lock.yaml'));
}

fs.mkdirSync(fakeBin, { recursive: true });
for (const [name, main] of Object.entries({ npm: fakeNpm, pnpm: fakePnpm }))
  fs.writeFileSync(path.join(fakeBin, name), `#!/usr/bin/env node\n(${main})();\n`, {
    mode: 0o755,
  });

const env = {
  ...process.env,
  PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
  HOME: home,
  npm_config_cache: cache,
  npm_config_prefix: path.join(home, 'npm-prefix'),
  CLAUDE_KIT_STATE_DIR: state,
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'config'),
  CLAUDE_KIT_MEMORY_GUARD: 'off',
  CLAUDE_KIT_INSTALL_POLICY: '',
  CLAUDE_SESSION_ID: SESSION,
  CLAUDE_CODE_SESSION_ID: '',
  FAKE_LOG: log,
};

const read = (file) => fs.readFileSync(file, 'utf8');
const readJson = (file) => JSON.parse(read(file));
const names = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
const calls = () => (fs.existsSync(log) ? read(log).trim().split('\n').map(JSON.parse) : []);

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
}

function ckit(args, { cwd = home, root = cwd, vars = {} } = {}) {
  const run = spawnSync(process.execPath, [bin, 'installs', ...args], {
    cwd,
    env: { ...env, CLAUDE_KIT_ROOT: root, ...vars },
    encoding: 'utf8',
  });
  return { code: run.status, out: run.stdout, err: run.stderr };
}

function npmProject() {
  const dir = path.join(base, 'app');
  fs.rmSync(dir, { recursive: true, force: true });
  const packages = { 'node_modules/dep': { version: '1.0.0' } };
  write(path.join(dir, 'package.json'), { name: 'app', dependencies: { dep: '1.0.0' } });
  write(path.join(dir, 'package-lock.json'), {
    name: 'app',
    lockfileVersion: 3,
    packages: { '': { name: 'app' }, ...packages },
  });
  write(path.join(dir, 'node_modules/dep/package.json'), { name: 'dep', version: '1.0.0' });
  write(path.join(dir, 'node_modules/.package-lock.json'), { packages });
  fs.mkdirSync(path.join(dir, 'src'));
  return dir;
}

// Tabs on purpose: pnpm rewrites the file with spaces, so only a restore gives these bytes back.
function pnpmProject() {
  const dir = path.join(base, 'web');
  fs.rmSync(dir, { recursive: true, force: true });
  write(path.join(dir, 'package.json'), '{\n\t"name": "web",\n\t"devDependencies": {}\n}\n');
  write(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n\npackages:\n");
  write(path.join(dir, 'node_modules/.pnpm/lock.yaml'), "lockfileVersion: '9.0'\n\npackages:\n");
  write(path.join(dir, 'node_modules/.modules.yaml'), 'packageManager: pnpm@9.1.0\n');
  return dir;
}

function note(id, fields) {
  write(path.join(installs, 'notes', `${id}.json`), {
    id,
    session: SESSION,
    at: new Date().toISOString(),
    remove: null,
    where: null,
    ...fields,
  });
}

fs.mkdirSync(home, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  for (const target of [state, cache, log]) fs.rmSync(target, { recursive: true, force: true });
});

describe('ckit installs', () => {
  test('usage, unknown actions and unknown options', () => {
    const bare = ckit([]);
    assert.equal(bare.code, 2);
    assert.match(bare.err, /^usage: ckit installs add/);
    const help = ckit(['add', 'left-pad', '--help']);
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: ckit installs add/);
    assert.equal(ckit(['purge']).code, 2);
    const option = ckit(['add', '--global', 'left-pad', ...WHY]);
    assert.equal(option.code, 2);
    assert.match(option.err, /install-guard: unknown option "--global" for `ckit installs add`/);
    assert.equal(ckit(['add', ...WHY]).code, 2);
    assert.equal(ckit(['keep', ...WHY]).code, 2);
    assert.deepEqual(calls(), []);
    assert.match(ckit(['list']).out, /^install-guard: nothing installed through ckit\.$/m);
  });

  test('a temporary tool goes through a throwaway cache and is removed without a trace', () => {
    const added = ckit(['add', 'left-pad', ...WHY]);
    assert.equal(added.code, 0, added.err);
    assert.match(
      added.out,
      /^install-guard: installed left-pad@1\.0\.0 temporarily \(\d+K\) into ckit's tool folder\.$/m,
    );
    assert.ok(
      added.out.includes(
        `commands (not on PATH in this shell, run by full path): ${path.join(toolbox, 'node_modules/.bin/left-pad')}`,
      ),
    );
    assert.match(added.out, /When the run is over: `ckit installs remove`\./);
    const [install] = calls();
    assert.deepEqual(install.argv.slice(0, 4), ['install', '--prefix', toolbox, '--cache']);
    assert.deepEqual(install.argv.slice(5), [
      '--no-audit',
      '--no-fund',
      '--no-update-notifier',
      '--loglevel=error',
      '--save-exact',
      'left-pad',
    ]);
    assert.equal(path.dirname(install.argv[4]), path.join(installs, 'tmp'));
    assert.deepEqual(names(path.join(installs, 'tmp')), []);
    assert.equal(readJson(path.join(toolbox, 'package.json')).name, 'ckit-toolbox');

    assert.match(
      ckit(['list']).out,
      /temporary, removed after the run \(`ckit installs remove`\)\n {2}left-pad@1\.0\.0 · tool \(commands: left-pad\) · \d+K · this session · why: "the fixture run needs it once"/,
    );
    const again = ckit(['add', 'left-pad', ...WHY]);
    assert.equal(again.code, 0);
    assert.match(again.out, /already in ckit's tool folder: left-pad/);
    assert.equal(calls().length, 1);

    const removed = ckit(['remove']);
    assert.equal(removed.code, 0, removed.out + removed.err);
    assert.match(
      removed.out,
      /^install-guard: removed left-pad \(\d+K\): removed from ckit's tool folder; its download cache was deleted right after the install$/m,
    );
    assert.match(removed.out, /^install-guard: nothing of it is left on this machine\.$/m);
    assert.deepEqual(calls()[1].argv.slice(0, 3), ['uninstall', '--prefix', toolbox]);
    assert.deepEqual(names(path.join(toolbox, 'node_modules')), ['.bin', '.package-lock.json']);
    assert.deepEqual(names(path.join(toolbox, 'node_modules/.bin')), []);
    assert.deepEqual(names(path.join(installs, 'entries')), []);
    assert.match(ckit(['list']).out, /nothing installed through ckit/);
    assert.match(ckit(['remove']).out, /^install-guard: nothing to remove\.$/m);
  });

  test('a tool whose folder is on PATH is announced by its command name', () => {
    const vars = { PATH: `${env.PATH}${path.delimiter}${path.join(toolbox, 'node_modules/.bin')}` };
    assert.match(ckit(['add', 'left-pad', ...WHY], { vars }).out, /^ {2}commands: left-pad$/m);
  });

  test('keep leaves a tool for later sessions until it is removed by name', () => {
    ckit(['add', 'left-pad', ...WHY]);
    const kept = ckit(['keep', 'left-pad', '--why', 'every fixture script calls it']);
    assert.equal(kept.code, 0, kept.err);
    assert.match(
      kept.out,
      /^install-guard: kept left-pad: stays in ckit's tool folder for later sessions$/m,
    );
    assert.match(
      ckit(['list']).out,
      /kept at your request \(`ckit installs remove <name>`\)\n {2}left-pad@1\.0\.0 · tool \(commands: left-pad\) · \d+K · since \d{4}-\d\d-\d\d · "every fixture script calls it"/,
    );
    assert.match(ckit(['remove']).out, /nothing to remove/);
    assert.match(ckit(['remove', '--orphans']).out, /nothing to remove/);
    assert.ok(fs.existsSync(path.join(toolbox, 'node_modules/left-pad')));
    const removed = ckit(['remove', 'left-pad']);
    assert.equal(removed.code, 0, removed.out + removed.err);
    assert.match(removed.out, /removed left-pad/);
    assert.equal(fs.existsSync(path.join(toolbox, 'node_modules/left-pad')), false);
  });

  test('a package for one run leaves an npm project exactly as it was', () => {
    const app = npmProject();
    const files = ['package.json', 'package-lock.json'].map((name) => path.join(app, name));
    const before = files.map(read);
    const added = ckit(['add', '--project', 'jsdom@24.0.0', ...WHY], {
      cwd: path.join(app, 'src'),
      root: app,
    });
    assert.equal(added.code, 0, added.err);
    assert.match(
      added.out,
      /^install-guard: installed jsdom@24\.0\.0 temporarily \(\d+K\) into node_modules of app\.$/m,
    );
    assert.match(added.out, /package\.json and the lockfile are unchanged\./);
    const [install] = calls();
    assert.deepEqual(install.argv.slice(0, 3), ['install', '--no-save', '--cache']);
    assert.equal(install.argv.at(-1), 'jsdom@24.0.0');
    assert.equal(install.cwd, app);
    assert.equal(fs.existsSync(install.argv[3]), false);
    assert.equal(readJson(path.join(app, 'node_modules/jsdom/package.json')).version, '24.0.0');
    assert.deepEqual(files.map(read), before);
    assert.match(
      ckit(['list'], { cwd: app }).out,
      /jsdom@24\.0\.0 · app \(npm\) · \d+K · this session/,
    );

    const removed = ckit(['remove'], { cwd: app });
    assert.equal(removed.code, 0, removed.out + removed.err);
    assert.match(
      removed.out,
      /^install-guard: removed jsdom \(\d+K\): removed from node_modules of app; package\.json and the lockfile are untouched; its download cache was deleted right after the install$/m,
    );
    assert.match(removed.out, /nothing of it is left on this machine/);
    assert.deepEqual(calls()[1].argv.slice(0, 2), ['uninstall', '--no-save']);
    assert.equal(calls()[1].argv.at(-1), 'jsdom');
    assert.equal(fs.existsSync(path.join(app, 'node_modules/jsdom')), false);
    assert.ok(fs.existsSync(path.join(app, 'node_modules/dep')));
    assert.deepEqual(files.map(read), before);
  });

  test('keeping a project package turns it into a devDependency', () => {
    const app = npmProject();
    ckit(['add', '--project', 'jsdom@24.0.0', ...WHY], { cwd: app });
    const kept = ckit(['keep', 'jsdom', '--why', 'every component test renders into it'], {
      cwd: app,
    });
    assert.equal(kept.code, 0, kept.out + kept.err);
    assert.match(
      kept.out,
      /^install-guard: kept jsdom: saved as a devDependency of app \(package\.json and the lockfile changed\)$/m,
    );
    assert.deepEqual(calls()[1].argv, [
      'install',
      '--save-dev',
      '--no-audit',
      '--no-fund',
      '--no-update-notifier',
      '--loglevel=error',
      'jsdom@24.0.0',
    ]);
    assert.equal(readJson(path.join(app, 'package.json')).devDependencies.jsdom, '24.0.0');
    assert.match(ckit(['list'], { cwd: app }).out, /nothing installed through ckit/);
  });

  test('a project that is out of line with its lockfile is refused before npm runs', () => {
    const app = npmProject();
    const present = ckit(['add', '--project', 'dep', ...WHY], { cwd: app });
    assert.equal(present.code, 1);
    assert.match(present.err, /install-guard: dep is already installed in app; use it/);
    write(path.join(app, 'node_modules/stray/package.json'), { name: 'stray', version: '0.0.1' });
    const drift = ckit(['add', '--project', 'jsdom', ...WHY], { cwd: app });
    assert.equal(drift.code, 1);
    assert.match(
      drift.err,
      /install-guard: in app, node_modules holds packages its lockfile does not list \(stray\), and npm would delete them; nothing was installed/,
    );
    const nowhere = ckit(['add', '--project', 'jsdom', ...WHY]);
    assert.equal(nowhere.code, 1);
    assert.match(nowhere.err, /install-guard: no package\.json here/);
    assert.deepEqual(calls(), []);
    assert.deepEqual(names(path.join(installs, 'entries')), []);
  });

  test('in a pnpm project the manifests come back byte for byte and the store is reported', () => {
    const web = pnpmProject();
    const files = ['package.json', 'pnpm-lock.yaml'].map((name) => path.join(web, name));
    const before = files.map(read);
    const added = ckit(['add', '--project', 'vitest-axe', ...WHY], { cwd: web });
    assert.equal(added.code, 0, added.err);
    assert.match(
      added.out,
      /^install-guard: installed vitest-axe@1\.0\.0 temporarily \(\d+K\) into node_modules of web\.$/m,
    );
    assert.match(
      added.out,
      /package\.json and pnpm-lock\.yaml were edited; `ckit installs remove` puts them back byte for byte\./,
    );
    assert.deepEqual(calls(), [{ tool: 'pnpm', argv: ['add', '-D', 'vitest-axe'], cwd: web }]);
    assert.notDeepEqual(files.map(read), before);

    const removed = ckit(['remove'], { cwd: web });
    assert.equal(removed.code, 0, removed.out + removed.err);
    assert.match(
      removed.out,
      /^install-guard: removed vitest-axe \(\d+K\): removed from node_modules of web; package\.json and pnpm-lock\.yaml restored byte for byte$/m,
    );
    assert.match(
      removed.out,
      /^ {2}still on disk: pnpm's shared store still holds the downloaded files \(about \d+K\); `pnpm store prune` frees them/m,
    );
    assert.doesNotMatch(removed.out, /nothing of it is left/);
    assert.deepEqual(calls()[1].argv, ['remove', 'vitest-axe']);
    assert.deepEqual(files.map(read), before);
    assert.equal(fs.existsSync(path.join(web, 'node_modules/vitest-axe')), false);
    assert.deepEqual(names(path.join(web, 'node_modules/.pnpm')), ['lock.yaml']);
    assert.deepEqual(names(path.join(installs, 'snapshots')), []);
  });

  test('remove only touches this session unless it is told otherwise', () => {
    const other = { vars: { CLAUDE_SESSION_ID: OTHER } };
    ckit(['add', 'tool-a', ...WHY]);
    ckit(['add', 'tool-b', ...WHY], other);
    const alone = ckit(['remove', 'tool-b']);
    assert.equal(alone.code, 1);
    assert.match(
      alone.out,
      /^install-guard: left tool-b alone: session cli-sess installed it and is still running\.$/m,
    );
    assert.match(ckit(['list']).out, /tool-b@1\.0\.0 .* · session cli-sess · why/);
    const mine = ckit(['remove', '--orphans']);
    assert.match(mine.out, /removed tool-a/);
    assert.doesNotMatch(mine.out, /tool-b/);

    write(path.join(installs, 'ended', OTHER), '');
    assert.match(
      ckit(['list']).out,
      /tool-b@1\.0\.0 .* · left behind by an earlier session \(`ckit installs remove --orphans`\)/,
    );
    assert.match(ckit(['remove']).out, /nothing to remove/);
    assert.match(ckit(['remove', '--orphans']).out, /removed tool-b/);

    ckit(['add', 'tool-c', ...WHY]);
    ckit(['add', 'tool-d', ...WHY, '--session', OTHER]);
    const all = ckit(['remove'], { vars: { CLAUDE_SESSION_ID: '' } });
    assert.equal(all.code, 0, all.out + all.err);
    assert.match(all.out, /removed tool-c/);
    assert.match(all.out, /removed tool-d/);
    assert.deepEqual(names(path.join(installs, 'entries')), []);
  });

  test('installs that stay are listed; an npx copy can be deleted, the rest only forgotten', () => {
    const copy = path.join(cache, '_npx', '0123456789abcdef');
    write(path.join(copy, 'package.json'), { _npx: { packages: ['cowsay'] } });
    write(path.join(copy, 'node_modules/cowsay/package.json'), { name: 'cowsay' });
    note('aaaa1111-abc123', {
      kind: 'runner',
      tool: 'npx',
      family: 'npm',
      names: ['cowsay'],
      specs: ['cowsay'],
      at: '2026-01-01T00:00:00.000Z',
    });
    note('aaaa1112-abc124', {
      kind: 'user',
      tool: 'pip install',
      family: 'pip',
      names: ['requests'],
      specs: ['requests'],
      remove: 'pip uninstall -y requests',
      at: '2026-01-02T00:00:00.000Z',
    });
    assert.match(
      ckit(['list']).out,
      /^install-guard: stays on this machine, approved by you \(ckit does not remove these\)\n {2}`npx cowsay` · \d+K in ~\/npm-cache\/_npx\/0123456789abcdef · remove: `ckit installs remove cowsay`\n {2}`pip install requests` · remove: `pip uninstall -y requests`$/m,
    );

    const npx = ckit(['remove', 'cowsay']);
    assert.equal(npx.code, 0, npx.out + npx.err);
    assert.match(npx.out, /^install-guard: removed `npx cowsay`: deleted its npx copy \(\d+K\)$/m);
    assert.match(
      npx.out,
      /^ {2}still on disk: the downloaded archives stay in npm's shared cache; `npm cache clean --force` empties all of it$/m,
    );
    assert.doesNotMatch(npx.out, /nothing of it is left/);
    assert.equal(fs.existsSync(copy), false);

    const pip = ckit(['remove', 'requests']);
    assert.equal(pip.code, 1);
    assert.match(
      pip.out,
      /^install-guard: NOT removed `pip install requests`: ckit cannot remove it; run `pip uninstall -y requests`\n {2}once it is gone, drop it from the list: `ckit installs remove requests --forget`$/m,
    );
    assert.equal(ckit(['remove', '--forget']).code, 2);
    assert.equal(ckit(['remove', 'nope', '--forget']).code, 1);
    const forgotten = ckit(['remove', 'requests', '--forget']);
    assert.equal(forgotten.code, 0);
    assert.match(
      forgotten.out,
      /^install-guard: dropped `pip install requests` from the list; nothing was removed from disk\.$/m,
    );
    assert.match(ckit(['list']).out, /nothing installed through ckit/);
    assert.deepEqual(calls(), []);
  });

  test('a failed install records nothing and names that are not on the ledger fail', () => {
    const failed = ckit(['add', 'left-pad', ...WHY], { vars: { FAKE_NPM_EXIT: '1' } });
    assert.equal(failed.code, 1);
    assert.match(failed.err, /^install-guard: npm exited with 1; nothing was installed$/m);
    const missing = ckit(['add', 'left-pad', ...WHY], { vars: { PATH: path.join(base, 'none') } });
    assert.equal(missing.code, 1);
    assert.match(missing.err, /^install-guard: could not run npm: /m);
    assert.deepEqual(names(path.join(installs, 'entries')), []);
    assert.deepEqual(names(path.join(installs, 'tmp')), []);

    const keep = ckit(['keep', 'nope', '--why', 'used in every run']);
    assert.equal(keep.code, 1);
    assert.match(keep.err, /nothing temporary is named nope; see `ckit installs list`/);
    const remove = ckit(['remove', 'nope']);
    assert.equal(remove.code, 1);
    assert.match(remove.err, /nothing installed through ckit is named nope/);
  });

  test('a ledger file that is not an entry is never acted on', () => {
    write(path.join(installs, 'entries', 'forged.json'), {
      id: 'forged-000000',
      kind: 'tool',
      manager: 'npm',
      dir: toolbox,
      names: ['left-pad; rm -rf ~'],
      specs: ['left-pad; rm -rf ~'],
      added: [],
      session: SESSION,
      kept: false,
    });
    const removed = ckit(['remove']);
    assert.equal(removed.code, 0);
    assert.match(removed.out, /nothing to remove/);
    assert.match(ckit(['list']).out, /ignored unreadable ledger files: forged\.json/);
    assert.deepEqual(calls(), []);
  });
});
