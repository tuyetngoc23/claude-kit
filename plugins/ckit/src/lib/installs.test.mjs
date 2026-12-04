// Run: node --test src/lib/installs.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { packageName } from './install-rules.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-installs-')));
const repo = path.join(base, 'repo');
fs.mkdirSync(repo);
process.env.CLAUDE_KIT_ROOT = repo;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
const installs = await import('./installs.mjs');
const ops = await import('./install-ops.mjs');
after(() => fs.rmSync(base, { recursive: true, force: true }));

const SESSION = 'sess-1234-5678-abcd';
const OTHER = 'sess-9999-0000-ffff';
const reset = () => fs.rmSync(installs.INSTALLS_DIR, { recursive: true, force: true });
const read = (file) => fs.readFileSync(file, 'utf8');
const readJson = (file) => JSON.parse(read(file));
const state = (...parts) => path.join(installs.INSTALLS_DIR, ...parts);
const visible = (dir) =>
  fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => !name.startsWith('.')) : [];

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
}

function recordModules(root) {
  const modules = path.join(root, 'node_modules');
  const packages = visible(modules).map((name) => [
    `node_modules/${name}`,
    { version: readJson(path.join(modules, name, 'package.json')).version },
  ]);
  write(path.join(modules, '.package-lock.json'), { packages: Object.fromEntries(packages) });
}

function npmProject(name, locked = { dep: '1.0.0' }) {
  const dir = path.join(base, name);
  const packages = Object.entries(locked).map(([pkg, version]) => [
    `node_modules/${pkg}`,
    { version },
  ]);
  write(path.join(dir, 'package.json'), { name, dependencies: locked });
  write(path.join(dir, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: { '': { name }, ...Object.fromEntries(packages) },
  });
  for (const [pkg, version] of Object.entries(locked))
    write(path.join(dir, 'node_modules', pkg, 'package.json'), { name: pkg, version });
  recordModules(dir);
  return dir;
}

// Tabs on purpose: a package manager rewrites the file with spaces, so only a restore from the
// copy gives these bytes back.
function pnpmProject(name, { workspace = false } = {}) {
  const dir = path.join(base, name);
  write(path.join(dir, 'package.json'), `{\n\t"name": "${name}",\n\t"dependencies": {}\n}\n`);
  write(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  write(path.join(dir, 'node_modules', '.pnpm', 'lock.yaml'), "lockfileVersion: '9.0'\n");
  write(path.join(dir, 'node_modules', '.modules.yaml'), 'packageManager: pnpm@9.1.0\n');
  if (workspace) write(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
  return dir;
}

// A stand-in for npm with the one behaviour the ledger must survive: every run deletes whatever
// neither the lockfile nor the command line names.
function fakeNpm(args, cwd, { rewrite, deps = {} }) {
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
  const root = value('--prefix') ?? cwd;
  const modules = path.join(root, 'node_modules');
  const named = args
    .slice(1)
    .filter(
      (arg, i, rest) => !arg.startsWith('-') && !['--prefix', '--cache'].includes(rest[i - 1]),
    );
  if (value('--cache')) write(path.join(value('--cache'), 'blob'), 'downloaded');
  const save = !args.includes('--no-save');
  const lockFile = path.join(root, 'package-lock.json');
  const lock = fs.existsSync(lockFile) ? readJson(lockFile) : { packages: { '': {} } };
  const kept = new Set(
    Object.keys(lock.packages)
      .filter(Boolean)
      .map((key) => key.slice('node_modules/'.length)),
  );
  for (const spec of named) {
    const name = packageName(spec);
    const versions = { [name]: spec.slice(name.length + 1) || '1.0.0' };
    for (const dep of deps[name] ?? [`${name}-dep`]) versions[dep] = '0.1.0';
    for (const [pkg, version] of Object.entries(versions)) {
      if (args[0] === 'install') {
        write(path.join(modules, pkg, 'package.json'), { name: pkg, version });
        kept.add(pkg);
        if (save) lock.packages[`node_modules/${pkg}`] = { version };
      } else {
        kept.delete(pkg);
        if (save) delete lock.packages[`node_modules/${pkg}`];
      }
    }
    if (args[0] === 'install') write(path.join(modules, '.bin', name), '#!/bin/sh\n');
    else fs.rmSync(path.join(modules, '.bin', name), { force: true });
  }
  for (const pkg of visible(modules))
    if (!kept.has(pkg)) fs.rmSync(path.join(modules, pkg), { recursive: true });
  if (save) write(lockFile, lock);
  recordModules(root);
  if (rewrite) fs.appendFileSync(path.join(root, 'package.json'), '\n');
  return 0;
}

function fakePnpm(args, cwd) {
  let root = cwd;
  while (!fs.existsSync(path.join(root, 'pnpm-lock.yaml')) && path.dirname(root) !== root)
    root = path.dirname(root);
  const manifest = readJson(path.join(cwd, 'package.json'));
  manifest.devDependencies ??= {};
  let lock = read(path.join(root, 'pnpm-lock.yaml'));
  for (const spec of args.slice(1).filter((arg) => !arg.startsWith('-'))) {
    const name = packageName(spec);
    const line = `  ${name}@1.0.0: {}\n`;
    const stored = path.join(root, 'node_modules', '.pnpm', `${name.replace('/', '+')}@1.0.0`);
    const linked = path.join(cwd, 'node_modules', name);
    if (args[0] === 'add') {
      manifest.devDependencies[name] = '^1.0.0';
      lock += line;
      write(path.join(stored, 'node_modules', name, 'package.json'), { name, version: '1.0.0' });
      write(path.join(linked, 'package.json'), { name, version: '1.0.0' });
    } else {
      // Like pnpm, only the link goes: the copy in .pnpm is kept as a cache.
      delete manifest.devDependencies[name];
      lock = lock.replace(line, '');
      fs.rmSync(linked, { recursive: true, force: true });
    }
  }
  write(path.join(cwd, 'package.json'), manifest);
  write(path.join(root, 'pnpm-lock.yaml'), lock);
  write(path.join(root, 'node_modules', '.pnpm', 'lock.yaml'), lock);
  return 0;
}

function fakeRun(calls = [], options = {}) {
  return (command, args, { cwd }) => {
    calls.push({ command, args, cwd });
    if (options.status) return options.status;
    return command === 'npm' ? fakeNpm(args, cwd, options) : fakePnpm(args, cwd);
  };
}

const toolEntry = (id, fields = {}) =>
  installs.saveEntry({
    id,
    kind: 'tool',
    manager: 'npm',
    dir: installs.TOOLBOX,
    names: [id.slice(0, 4)],
    specs: [id.slice(0, 4)],
    added: [],
    at: new Date().toISOString(),
    kept: false,
    session: SESSION,
    ...fields,
  });

describe('ledger', () => {
  beforeEach(reset);

  test('an entry that does not look like one ckit wrote is ignored and never acted on', () => {
    const good = toolEntry('good00-0a1b2c');
    const bad = [
      { ...good, id: 'bad000-000001', names: ['foo; rm -rf ~'] },
      { ...good, id: 'bad000-000002', specs: ['left-pad', '--global'] },
      { ...good, id: 'bad000-000003', added: ['node_modules/../../etc'] },
      { ...good, id: 'bad000-000004', dir: base },
      { ...good, id: 'bad000-000006', virtual: ['../../etc'] },
      {
        ...good,
        id: 'bad000-000005',
        kind: 'project',
        dir: base,
        root: base,
        files: [{ path: path.join(base, 'elsewhere', 'package.json'), copy: 0 }],
      },
    ];
    bad.forEach(installs.saveEntry);
    assert.deepEqual(
      installs.readEntries().map((entry) => entry.id),
      [good.id],
    );
    assert.equal(installs.unreadableEntries().length, bad.length);
    assert.equal(installs.isEntry({ ...good, id: '../escape' }), false);
    const calls = [];
    assert.deepEqual(ops.removeEntries(bad, { run: fakeRun(calls) }), []);
    assert.deepEqual(ops.keepEntries(bad, { run: fakeRun(calls) }), []);
    assert.deepEqual(calls, []);
  });

  test('an approved install becomes a note only after its command has run', () => {
    const note = {
      kind: 'runner',
      tool: 'npx',
      family: 'npm',
      names: ['cowsay'],
      specs: ['cowsay'],
      remove: null,
      where: null,
    };
    installs.savePending('toolu_01', SESSION, [note]);
    installs.savePending('../../escape', SESSION, [note]);
    installs.savePending('toolu_02', SESSION, []);
    assert.deepEqual(fs.readdirSync(state('pending')), ['toolu_01.json']);
    assert.deepEqual(installs.readNotes(), []);
    assert.deepEqual(installs.settlePending('toolu_declined'), []);
    const [saved] = installs.settlePending('toolu_01');
    assert.deepEqual([saved.kind, saved.session, saved.specs], ['runner', SESSION, ['cowsay']]);
    assert.deepEqual(installs.settlePending('toolu_01'), []);
    installs.savePending('toolu_03', OTHER, [note, { kind: 'nonsense' }]);
    assert.equal(installs.settlePending('toolu_03').length, 1);
    assert.deepEqual(
      installs.readNotes().map((item) => [item.id, item.session]),
      [[saved.id, OTHER]],
    );
    installs.dropNote(saved);
    assert.deepEqual(installs.readNotes(), []);
  });

  test('events are read once; leftovers are the installs nobody is left to remove', () => {
    installs.recordEvent(SESSION, { type: 'add', names: ['a'], bytes: 10 });
    installs.recordEvent(SESSION, { type: 'remove', names: ['a'], bytes: 10 });
    fs.appendFileSync(state('events', `${SESSION}.jsonl`), 'not json\n');
    assert.deepEqual(
      installs.takeEvents(SESSION).map((event) => event.type),
      ['add', 'remove'],
    );
    assert.deepEqual(installs.takeEvents(SESSION), []);

    const dead = 'sess-dead-0000-0000';
    toolEntry('mine00-000001');
    toolEntry('live00-000002', { session: OTHER });
    toolEntry('dead00-000003', { session: dead });
    toolEntry('old000-000004', { session: OTHER, at: '2020-01-01T00:00:00.000Z' });
    toolEntry('anon00-000005', { session: null });
    toolEntry('kept00-000006', { session: dead, kept: true });
    installs.markEnded(dead);
    const ids = (entries) => entries.map((entry) => entry.id).sort();
    assert.deepEqual(ids(installs.leftovers(SESSION)), [
      'anon00-000005',
      'dead00-000003',
      'old000-000004',
    ]);
    installs.markStarted(dead);
    assert.deepEqual(ids(installs.leftovers(SESSION)), ['anon00-000005', 'old000-000004']);
    assert.deepEqual(ids(installs.temporaryEntries(SESSION)), ['mine00-000001']);
  });

  test('pruneState drops stale scratch data but never a copy an entry still needs', () => {
    const old = new Date(Date.now() - 3 * 86_400_000);
    const stale = (kind, name) => {
      write(state(kind, name, 'x'), 'x');
      fs.utimesSync(state(kind, name), old, old);
      return state(kind, name);
    };
    const paths = [
      stale('tmp', 'old000-00000a'),
      stale('snapshots', 'gone00-00000b'),
      stale('snapshots', 'keep00-00000c'),
      state('tmp', 'new000-00000d'),
    ];
    write(path.join(paths[3], 'x'), 'x');
    toolEntry('keep00-00000c');
    installs.pruneState();
    assert.deepEqual(
      paths.map((file) => fs.existsSync(file)),
      [false, false, true, true],
    );
  });

  test('sizes are disk usage and count a hard-linked file once', () => {
    const dir = path.join(base, 'sized');
    write(path.join(dir, 'a'), 'x'.repeat(10_000));
    fs.linkSync(path.join(dir, 'a'), path.join(dir, 'b'));
    const single = installs.dirSize(path.join(dir, 'a'));
    assert.ok(single >= 10_000);
    assert.ok(installs.dirSize(dir) < single * 2);
    assert.deepEqual(
      [0, 900, 5 * 1024 ** 2, 3 * 1024 ** 3].map((bytes) => installs.formatBytes(bytes)),
      ['0K', '1K', '5.0M', '3.0G'],
    );
  });
});

describe('what is on the machine', () => {
  beforeEach(reset);

  test('projectOf finds the package and the folder whose lockfile governs it', () => {
    npmProject('repo');
    write(path.join(repo, 'apps', 'web', 'package.json'), { name: 'web' });
    fs.mkdirSync(path.join(repo, 'apps', 'web', 'src'), { recursive: true });
    assert.deepEqual(installs.projectOf(path.join(repo, 'apps', 'web', 'src')), {
      dir: path.join(repo, 'apps', 'web'),
      root: repo,
      manager: 'npm',
      label: 'apps/web',
      modules: true,
    });
    assert.equal(installs.projectOf(repo).label, 'repo');
    const loose = path.join(base, 'loose');
    write(path.join(loose, 'package.json'), { name: 'loose' });
    fs.mkdirSync(path.join(loose, 'nested'));
    assert.equal(installs.projectOf(path.join(loose, 'nested')), null);
    const { manager, modules } = installs.projectOf(loose);
    assert.deepEqual([manager, modules], [null, false]);
    assert.equal(installs.projectOf(pnpmProject('pn')).manager, 'pnpm');
  });

  test('an npm project out of line with its lockfile is reported', () => {
    const dir = npmProject('drift');
    const lockFile = path.join(dir, 'package-lock.json');
    const lock = readJson(lockFile);
    lock.packages['node_modules/skipped'] = { version: '1.0.0', optional: true };
    lock.packages['node_modules/sibling'] = { resolved: 'packages/sibling', link: true };
    write(lockFile, lock);
    const project = installs.projectOf(dir);
    assert.equal(installs.projectDrift(project), null);

    const linked = path.join(dir, 'node_modules', '@scope', 'linked', 'package.json');
    write(linked, { name: '@scope/linked', version: '1.0.0' });
    assert.match(
      installs.projectDrift(project),
      /does not list \(@scope\/linked\), and npm would delete them/,
    );
    const ours = { kind: 'project', dir, root: dir, names: ['@scope/linked'] };
    toolEntry('ours00-00000a', { ...ours, specs: ['@scope/linked'] });
    assert.equal(installs.projectDrift(project), null);

    fs.rmSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
    assert.match(installs.projectDrift(project), /not installed \(dep\), and npm would install/);
    write(path.join(dir, 'node_modules', 'dep', 'package.json'), { name: 'dep', version: '2.0.0' });
    write(path.join(dir, 'node_modules', '.package-lock.json'), {
      packages: { 'node_modules/dep': { version: '2.0.0' } },
    });
    assert.match(installs.projectDrift(project), /other versions than the lockfile lists \(dep\)/);
    fs.rmSync(lockFile);
    assert.match(installs.projectDrift(project), /no package-lock\.json in the current format/);
  });

  test('a pnpm project is in line only when both lockfiles agree', () => {
    const dir = pnpmProject('pnpm-drift');
    const project = installs.projectOf(dir);
    assert.equal(installs.projectDrift(project), null);
    fs.appendFileSync(path.join(dir, 'pnpm-lock.yaml'), 'extra: 1\n');
    assert.match(installs.projectDrift(project), /does not match pnpm-lock\.yaml byte for byte/);
    installs.markSynced(dir);
    assert.equal(installs.projectDrift(project), null);
    fs.appendFileSync(path.join(dir, 'pnpm-lock.yaml'), 'more: 2\n');
    assert.match(installs.projectDrift(project), /byte for byte/);
    fs.rmSync(path.join(dir, 'node_modules', '.pnpm', 'lock.yaml'));
    assert.match(installs.projectDrift(project), /is missing/);
  });

  test('a tool is found in the toolbox, among global packages or on PATH', () => {
    const prefix = path.join(base, 'prefix');
    const bin = path.join(base, 'bin');
    const globals = path.join(prefix, 'lib', 'node_modules');
    write(path.join(globals, 'globalpkg', 'package.json'), { version: '2.0.0' });
    write(path.join(bin, 'onpath'), '#!/bin/sh\n');
    fs.chmodSync(path.join(bin, 'onpath'), 0o755);
    write(path.join(installs.TOOLBOX, 'node_modules', 'held', 'package.json'), {
      version: '1.0.0',
    });
    const lookup = installs.machineLookup({
      PATH: bin,
      npm_config_prefix: prefix,
      npm_config_cache: path.join(base, 'cache'),
    });
    assert.deepEqual(lookup.tool('held'), { present: "ckit's tool folder" });
    assert.deepEqual(lookup.tool('held@1.0.0'), { present: "ckit's tool folder" });
    assert.deepEqual(lookup.tool('held@2.0.0'), { conflict: '1.0.0' });
    assert.deepEqual(lookup.tool('globalpkg'), { present: 'global npm packages' });
    assert.deepEqual(lookup.tool('globalpkg@9.9.9'), {});
    assert.deepEqual(lookup.tool('onpath'), { present: path.join(bin, 'onpath') });
    assert.deepEqual(lookup.tool('absent'), {});
  });

  test('a runner is present when it would start without downloading', () => {
    const prefix = path.join(base, 'prefix2');
    const cache = path.join(base, 'cache2');
    const bin = path.join(base, 'bin2');
    const project = npmProject('runner');
    const copy = path.join(cache, '_npx', '0123456789abcdef');
    write(path.join(project, 'node_modules', '.bin', 'localbin'), '');
    write(path.join(prefix, 'bin', 'globalbin'), '');
    write(path.join(copy, 'package.json'), { _npx: { packages: ['cached@1.2.3'] } });
    write(path.join(copy, 'node_modules', 'cached', 'package.json'), { version: '1.2.3' });
    write(path.join(bin, 'rg'), '#!/bin/sh\n');
    fs.chmodSync(path.join(bin, 'rg'), 0o755);
    const lookup = installs.machineLookup({
      PATH: bin,
      npm_config_prefix: prefix,
      npm_config_cache: cache,
    });
    const npx = (spec) =>
      lookup.runner({
        family: 'npm',
        localFirst: true,
        command: spec,
        specs: [spec],
        names: [packageName(spec)],
        cwd: project,
      });
    assert.deepEqual(npx('localbin'), { present: true });
    assert.deepEqual(npx('globalbin'), { present: true });
    assert.deepEqual(npx('dep'), { present: true });
    assert.deepEqual(npx('dep@9.0.0'), {});
    assert.deepEqual(npx('cached@1.2.3'), { present: true });
    assert.deepEqual(npx('cached'), {});
    assert.deepEqual(npx('rg'), { direct: path.join(bin, 'rg') });
    assert.deepEqual(npx('absent'), {});

    const dlx = { kind: 'runner', family: 'pnpm', names: ['cowsay'], specs: ['cowsay'] };
    const call = { ...dlx, localFirst: false, command: 'cowsay', cwd: project };
    assert.deepEqual(lookup.runner(call), {});
    installs.savePending('toolu_r1', SESSION, [{ ...dlx, tool: 'pnpm dlx' }]);
    installs.settlePending('toolu_r1');
    assert.deepEqual(lookup.runner(call), { present: true });
    assert.deepEqual([lookup.approved('cowsay'), lookup.approved('rg')], [true, false]);
  });
});

describe('temporary tools', () => {
  beforeEach(reset);

  test('a tool goes into the toolbox through a throwaway cache and is removed completely', () => {
    const calls = [];
    const run = fakeRun(calls);
    const added = ops.addTool({
      specs: ['left-pad@1.3.0'],
      why: 'pads the table',
      session: SESSION,
      run,
    });
    const { entry } = added;
    const [{ command, args, cwd }] = calls;
    const cache = args[args.indexOf('--cache') + 1];
    assert.deepEqual([command, cwd], ['npm', installs.TOOLBOX]);
    assert.deepEqual(args, [
      'install',
      '--prefix',
      installs.TOOLBOX,
      '--cache',
      cache,
      '--no-audit',
      '--no-fund',
      '--no-update-notifier',
      '--loglevel=error',
      '--save-exact',
      'left-pad@1.3.0',
    ]);
    assert.equal(path.dirname(cache), state('tmp'));
    assert.equal(fs.existsSync(cache), false);
    assert.deepEqual([added.skipped, added.warnings], [[], []]);
    assert.deepEqual(
      [entry.kind, entry.names, entry.versions, entry.bins, entry.kept, entry.interrupted],
      ['tool', ['left-pad'], { 'left-pad': '1.3.0' }, ['left-pad'], false, false],
    );
    assert.deepEqual([entry.session, entry.why], [SESSION, 'pads the table']);
    assert.deepEqual(entry.added.sort(), ['node_modules/left-pad', 'node_modules/left-pad-dep']);
    assert.ok(entry.bytes > 0);
    assert.equal(readJson(path.join(installs.TOOLBOX, 'package.json')).name, 'ckit-toolbox');

    assert.deepEqual(ops.addTool({ specs: ['left-pad'], run }), {
      entry: null,
      skipped: ['left-pad'],
      warnings: [],
      failed: false,
    });
    assert.throws(
      () => ops.addTool({ specs: ['left-pad@2.0.0'], run }),
      /left-pad 1\.3\.0 is already in ckit's tool folder/,
    );
    assert.equal(calls.length, 1);

    const second = ops.addTool({ specs: ['cowsay'], session: SESSION, run }).entry;
    const held = (name) => fs.existsSync(path.join(installs.TOOLBOX, 'node_modules', name));
    assert.equal(held('left-pad'), true, 'saved in the toolbox, so the next install keeps it');

    const [receipt] = ops.removeEntries([entry], { run, session: SESSION });
    const removal = calls.at(-1).args;
    assert.deepEqual(
      [removal[0], removal[1], removal.at(-1), removal.includes('--no-save')],
      ['uninstall', '--prefix', 'left-pad', false],
    );
    assert.deepEqual([receipt.ok, receipt.left], [true, []]);
    assert.match(receipt.detail, /removed from ckit's tool folder/);
    assert.deepEqual(
      [held('left-pad'), held('left-pad-dep'), held('cowsay')],
      [false, false, true],
    );
    assert.deepEqual(
      installs.readEntries().map((item) => item.id),
      [second.id],
    );
    assert.deepEqual(
      installs.takeEvents(SESSION).map((event) => [event.type, event.names[0]]),
      [
        ['add', 'left-pad'],
        ['add', 'cowsay'],
        ['remove', 'left-pad'],
      ],
    );
    assert.deepEqual(fs.readdirSync(state('tmp')), []);
  });

  test('a failed install records nothing; an interrupted one stays on the ledger', () => {
    const failing = fakeRun([], { status: 1 });
    assert.throws(
      () => ops.addTool({ specs: ['left-pad'], run: failing }),
      /npm exited with 1; nothing was installed/,
    );
    const missing = () => {
      throw Object.assign(new ops.InstallError('could not run npm'), { notStarted: true });
    };
    assert.throws(() => ops.addTool({ specs: ['left-pad'], run: missing }), /could not run npm/);
    assert.deepEqual(installs.readEntries(), []);

    const killed = () => {
      throw new Error('killed');
    };
    assert.throws(
      () => ops.addTool({ specs: ['left-pad'], session: SESSION, run: killed }),
      /killed/,
    );
    const [entry] = installs.temporaryEntries(SESSION);
    assert.deepEqual([entry.names, entry.interrupted], [['left-pad'], true]);
    for (const specs of [[], ['./local.tgz'], ['a; rm -rf x'], ['--global']])
      assert.throws(() => ops.addTool({ specs, run: killed }), ops.InstallError);
  });

  test('a lock left behind by a dead process is taken over', () => {
    write(state('locks', 'toolbox', 'pid'), '999999999');
    assert.ok(ops.addTool({ specs: ['left-pad'], run: fakeRun() }).entry);
    assert.equal(fs.existsSync(state('locks', 'toolbox')), false);
  });
});

describe('temporary packages in an npm project', () => {
  beforeEach(reset);
  const manifests = (dir) =>
    ['package.json', 'package-lock.json'].map((name) => read(path.join(dir, name)));
  const modules = (dir) => visible(path.join(dir, 'node_modules')).sort();

  test('package.json and the lockfile never change, and removal leaves the project as it was', () => {
    const dir = npmProject('npm-app');
    const before = manifests(dir);
    const calls = [];
    const run = fakeRun(calls);
    const options = { why: 'DOM for one test run', session: SESSION, cwd: dir, run };
    const { entry, warnings } = ops.addProject({ specs: ['jsdom'], ...options });
    const [{ args, cwd }] = calls;
    assert.deepEqual(
      [args.slice(0, 3), args.at(-1), cwd],
      [['install', '--no-save', '--cache'], 'jsdom', dir],
    );
    assert.deepEqual(warnings, []);
    assert.deepEqual(
      [entry.kind, entry.manager, entry.dir, entry.root, entry.versions],
      ['project', 'npm', dir, dir, { jsdom: '1.0.0' }],
    );
    assert.deepEqual(entry.added.sort(), ['node_modules/jsdom', 'node_modules/jsdom-dep']);
    assert.equal(installs.projectDrift(installs.projectOf(dir)), null);

    const second = ops.addProject({ specs: ['msw@2.0.0'], ...options }).entry;
    assert.deepEqual(calls[1].args.slice(-2), ['jsdom@1.0.0', 'msw@2.0.0']);
    assert.deepEqual(modules(dir), ['dep', 'jsdom', 'jsdom-dep', 'msw', 'msw-dep']);

    const [first] = ops.removeEntries([entry], { run, session: SESSION });
    assert.deepEqual([calls[2].args[0], calls[2].args.at(-1)], ['install', 'msw@2.0.0']);
    assert.equal(first.ok, true);
    assert.deepEqual(modules(dir), ['dep', 'msw', 'msw-dep']);

    const [last] = ops.removeEntries([second], { run, session: SESSION });
    assert.deepEqual([calls[3].args[0], calls[3].args.at(-1)], ['uninstall', 'msw']);
    assert.match(last.detail, /package\.json and the lockfile are untouched/);
    assert.deepEqual(last.left, []);
    assert.deepEqual(modules(dir), ['dep']);
    assert.deepEqual(manifests(dir), before);
    assert.deepEqual(installs.readEntries(), []);
    assert.deepEqual(fs.readdirSync(state('tmp')), []);
  });

  test('a package that another temporary install still needs is handed over, not lost track of', () => {
    const dir = npmProject('npm-shared');
    const run = fakeRun([], { deps: { jsdom: ['shared'], msw: ['shared'] } });
    const first = ops.addProject({ specs: ['jsdom'], cwd: dir, run }).entry;
    const second = ops.addProject({ specs: ['msw'], cwd: dir, run }).entry;
    assert.deepEqual(
      [first.added.sort(), second.added],
      [['node_modules/jsdom', 'node_modules/shared'], ['node_modules/msw']],
    );
    assert.deepEqual(ops.removeEntries([first], { run })[0].left, []);
    assert.deepEqual(installs.readEntries()[0].added, ['node_modules/msw', 'node_modules/shared']);
    assert.equal(installs.projectDrift(installs.projectOf(dir)), null);
    assert.equal(ops.removeEntries(installs.readEntries(), { run })[0].ok, true);
    assert.deepEqual(modules(dir), ['dep']);
  });

  test('npm runs from the folder that owns the lockfile, and a rewritten manifest is put back', () => {
    npmProject('repo');
    const web = path.join(repo, 'apps', 'web');
    write(path.join(web, 'package.json'), { name: 'web' });
    const before = manifests(repo);
    const calls = [];
    const run = fakeRun(calls, { rewrite: true });
    const { entry, warnings } = ops.addProject({ specs: ['jsdom'], cwd: web, run });
    assert.deepEqual(
      [calls[0].cwd, entry.dir, entry.root, entry.label],
      [repo, web, repo, 'apps/web'],
    );
    assert.match(warnings[0], /npm rewrote package\.json despite --no-save/);
    assert.deepEqual(manifests(repo), before);
    const [receipt] = ops.removeEntries([entry], { run });
    assert.match(
      receipt.detail,
      /node_modules of apps\/web.*npm rewrote package\.json; the original/,
    );
    assert.deepEqual(manifests(repo), before);
    assert.deepEqual(
      fs.existsSync(state('snapshots')) ? fs.readdirSync(state('snapshots')) : [],
      [],
    );
  });

  test('refusals: nowhere to install, already there, or a project out of line', () => {
    const calls = [];
    const run = fakeRun(calls);
    const refused = (cwd, pattern, specs = ['jsdom']) =>
      assert.throws(() => ops.addProject({ specs, cwd, run }), pattern);
    fs.mkdirSync(path.join(base, 'no-package'));
    refused(path.join(base, 'no-package'), /no package\.json here/);
    write(path.join(base, 'bare', 'package.json'), { name: 'bare' });
    write(path.join(base, 'bare', 'package-lock.json'), { packages: { '': {} } });
    refused(path.join(base, 'bare'), /dependencies of .*bare are not installed/);
    write(path.join(base, 'legacy', 'package.json'), { name: 'legacy' });
    write(path.join(base, 'legacy', 'yarn.lock'), '');
    fs.mkdirSync(path.join(base, 'legacy', 'node_modules'));
    refused(path.join(base, 'legacy'), /supports npm and pnpm projects; .*legacy uses yarn/);
    const dir = npmProject('refuse');
    refused(dir, /dep is already installed in .*refuse; use it/, ['dep']);
    write(path.join(dir, 'node_modules', 'linked', 'package.json'), { version: '1.0.0' });
    refused(dir, /npm would delete them; nothing was installed/);
    assert.deepEqual([calls, installs.readEntries()], [[], []]);
  });

  test('removal is refused, and says so, when npm would change more than the package', () => {
    const dir = npmProject('npm-refuse-remove');
    const calls = [];
    const run = fakeRun(calls);
    const { entry } = ops.addProject({ specs: ['jsdom'], cwd: dir, run });
    const linked = path.join(dir, 'node_modules', 'linked');
    write(path.join(linked, 'package.json'), { name: 'linked', version: '1.0.0' });
    const [refused] = ops.removeEntries([entry], { run });
    assert.equal(refused.ok, false);
    assert.match(
      refused.detail,
      /^left in place: .*\(linked\).* Run `npm uninstall --no-save jsdom` in /,
    );
    assert.deepEqual([calls.length, installs.readEntries().length], [1, 1]);

    fs.rmSync(linked, { recursive: true });
    fs.rmSync(path.join(dir, 'node_modules', 'jsdom'), { recursive: true });
    const [closed] = ops.removeEntries([entry], { run });
    assert.deepEqual([closed.ok, calls.length, installs.readEntries()], [true, 1, []]);
    assert.match(closed.left[0], /^jsdom-dep is still in .*node_modules$/);
  });
});

describe('temporary packages in a pnpm project', () => {
  beforeEach(reset);
  const manifests = (dir) =>
    ['package.json', 'pnpm-lock.yaml'].map((name) => read(path.join(dir, name)));

  test('the manifests pnpm edits come back byte for byte', () => {
    const dir = pnpmProject('pnpm-app');
    const before = manifests(dir);
    const calls = [];
    const run = fakeRun(calls);
    const { entry } = ops.addProject({ specs: ['jsdom'], session: SESSION, cwd: dir, run });
    assert.deepEqual(calls[0], { command: 'pnpm', args: ['add', '-D', 'jsdom'], cwd: dir });
    assert.notDeepEqual(manifests(dir), before);
    assert.deepEqual(
      entry.files.map((file) => [path.basename(file.path), file.before === file.after]),
      [
        ['package.json', false],
        ['pnpm-lock.yaml', false],
        ['pnpm-workspace.yaml', true],
      ],
    );
    assert.ok(entry.bytes > 0);
    assert.deepEqual(entry.virtual, ['jsdom@1.0.0']);

    const [receipt] = ops.removeEntries([entry], { run, session: SESSION });
    assert.deepEqual(calls[1].args, ['remove', 'jsdom']);
    assert.equal(receipt.ok, true);
    assert.match(receipt.detail, /package\.json and pnpm-lock\.yaml restored byte for byte/);
    assert.equal(receipt.left.length, 1);
    assert.match(receipt.left[0], /pnpm's shared store still holds .*`pnpm store prune`/);
    assert.deepEqual(manifests(dir), before);
    assert.deepEqual(visible(path.join(dir, 'node_modules', '.pnpm')), ['lock.yaml']);
    assert.equal(fs.existsSync(state('snapshots', entry.id)), false);
    assert.equal(installs.projectDrift(installs.projectOf(dir)), null);
  });

  test('a copy pnpm keeps is cleared only when no lockfile names the package any more', () => {
    const dir = pnpmProject('pnpm-cache');
    const run = fakeRun();
    const store = path.join(dir, 'node_modules', '.pnpm');
    write(path.join(store, 'older@2.0.0', 'node_modules', 'older', 'package.json'), {});
    const { entry } = ops.addProject({ specs: ['jsdom', '@scope/env'], cwd: dir, run });
    assert.deepEqual(entry.virtual, ['@scope+env@1.0.0', 'jsdom@1.0.0']);
    // Someone made jsdom a real dependency meanwhile: both lockfiles name it a second time.
    for (const lock of [path.join(dir, 'pnpm-lock.yaml'), path.join(store, 'lock.yaml')])
      fs.appendFileSync(lock, '  jsdom@1.0.0: {}\n');
    const [receipt] = ops.removeEntries([entry], { run });
    assert.equal(receipt.ok, true);
    assert.deepEqual(visible(store).sort(), ['jsdom@1.0.0', 'lock.yaml', 'older@2.0.0']);
    assert.match(receipt.left[0], /^jsdom@1\.0\.0 is still in .*\.pnpm: a lockfile names it/);
    assert.match(receipt.left[1], /pnpm's shared store/);
  });

  test('a folder ckit cannot read as name@version is left for pnpm to clear', () => {
    const dir = pnpmProject('pnpm-odd');
    const run = fakeRun();
    const { entry } = ops.addProject({ specs: ['jsdom'], cwd: dir, run });
    const store = path.join(dir, 'node_modules', '.pnpm');
    fs.mkdirSync(path.join(store, 'jsdom_0a1b2c3d'));
    const odd = installs.saveEntry({ ...entry, virtual: [...entry.virtual, 'jsdom_0a1b2c3d'] });
    const [receipt] = ops.removeEntries([odd], { run });
    assert.equal(receipt.ok, true);
    assert.deepEqual(visible(store).sort(), ['jsdom_0a1b2c3d', 'lock.yaml']);
    assert.match(receipt.left[0], /^jsdom_0a1b2c3d is still in /);
  });

  test('-w at a workspace root, newest first, and an edited file is left alone', () => {
    const dir = pnpmProject('pnpm-ws', { workspace: true });
    const before = manifests(dir);
    const calls = [];
    const run = fakeRun(calls);
    const first = ops.addProject({ specs: ['jsdom'], cwd: dir, run }).entry;
    const second = ops.addProject({ specs: ['msw'], cwd: dir, run }).entry;
    assert.deepEqual(calls[0].args, ['add', '-D', '-w', 'jsdom']);
    const receipts = ops.removeEntries([first, second], { run });
    assert.deepEqual(
      calls.slice(2).map((call) => call.args),
      [
        ['remove', '-w', 'msw'],
        ['remove', '-w', 'jsdom'],
      ],
    );
    assert.deepEqual(
      receipts.map((receipt) => receipt.ok),
      [true, true],
    );
    assert.deepEqual(manifests(dir), before);

    const third = ops.addProject({ specs: ['jsdom'], cwd: dir, run }).entry;
    fs.appendFileSync(path.join(dir, 'package.json'), '\n');
    const [receipt] = ops.removeEntries([third], { run });
    assert.equal(receipt.ok, true);
    assert.match(receipt.detail, /pnpm-lock\.yaml restored byte for byte/);
    assert.match(receipt.detail, /package\.json was edited after the install, so ckit left it/);
    assert.notEqual(read(path.join(dir, 'package.json')), before[0]);
  });

  test('a failed add puts the manifests back; a project out of line is not touched', () => {
    const dir = pnpmProject('pnpm-fail');
    const before = manifests(dir);
    const failing = () => {
      fs.appendFileSync(path.join(dir, 'package.json'), 'half written');
      return 1;
    };
    assert.throws(
      () => ops.addProject({ specs: ['jsdom'], cwd: dir, run: failing }),
      /pnpm exited with 1; nothing was installed/,
    );
    assert.deepEqual(manifests(dir), before);
    assert.deepEqual(installs.readEntries(), []);
    assert.deepEqual(fs.readdirSync(state('snapshots')), []);

    const calls = [];
    const run = fakeRun(calls);
    const { entry } = ops.addProject({ specs: ['jsdom'], cwd: dir, run });
    fs.appendFileSync(path.join(dir, 'pnpm-lock.yaml'), 'pulled: 1\n');
    const [refused] = ops.removeEntries([entry], { run });
    assert.equal(refused.ok, false);
    assert.match(refused.detail, /^left in place: .*byte for byte.* Run `pnpm remove jsdom` in /);
    assert.equal(calls.length, 1);
  });
});

describe('keeping', () => {
  beforeEach(reset);

  test('a kept tool stays on the ledger but is no longer temporary', () => {
    const run = fakeRun();
    const { entry } = ops.addTool({ specs: ['madge'], session: SESSION, run });
    const [receipt] = ops.keepEntries([entry], { why: 'used by every review', run });
    assert.deepEqual(
      [receipt.ok, receipt.detail, receipt.left],
      [true, "stays in ckit's tool folder for later sessions", []],
    );
    assert.deepEqual(installs.temporaryEntries(), []);
    const [kept] = installs.readEntries();
    assert.deepEqual([kept.kept, kept.keptWhy], [true, 'used by every review']);
    assert.deepEqual(
      installs.takeEvents(SESSION).map((event) => event.type),
      ['add', 'keep'],
    );
    assert.equal(ops.removeEntries([kept], { run })[0].ok, true);

    const gone = ops.addTool({ specs: ['madge'], run }).entry;
    fs.rmSync(path.join(installs.TOOLBOX, 'node_modules'), { recursive: true });
    const [vanished] = ops.keepEntries([gone], { run });
    assert.deepEqual([vanished.ok, installs.readEntries()], [false, []]);
    assert.match(vanished.detail, /no longer installed/);
  });

  test('a kept npm package is saved as a devDependency and the other temporary ones come back', () => {
    const dir = npmProject('npm-keep');
    const calls = [];
    const run = fakeRun(calls);
    const first = ops.addProject({ specs: ['jsdom'], cwd: dir, run }).entry;
    const second = ops.addProject({ specs: ['msw'], cwd: dir, run }).entry;
    const [receipt] = ops.keepEntries([first], { why: 'every test run needs a DOM', run });
    const [save, again] = calls.slice(2);
    assert.deepEqual(
      [save.args.slice(0, 2), save.args.at(-1), save.cwd],
      [['install', '--save-dev'], 'jsdom@1.0.0', dir],
    );
    assert.deepEqual(
      [again.args.slice(0, 2), again.args.at(-1)],
      [['install', '--no-save'], 'msw@1.0.0'],
    );
    assert.match(receipt.detail, /saved as a devDependency of .*npm-keep/);
    assert.deepEqual(receipt.left, []);
    assert.ok(readJson(path.join(dir, 'package-lock.json')).packages['node_modules/jsdom']);
    assert.deepEqual(
      installs.readEntries().map((entry) => entry.id),
      [second.id],
    );
    assert.equal(installs.projectDrift(installs.projectOf(dir)), null);

    const third = ops.addProject({ specs: ['nock'], cwd: dir, run }).entry;
    const onlySaving = (command, args, options) =>
      args.includes('--save-dev') ? run(command, args, options) : 1;
    const [lossy] = ops.keepEntries([third], { run: onlySaving });
    assert.equal(lossy.ok, true);
    assert.match(lossy.left[0], /could not be put back: msw; install them again/);
    assert.deepEqual(installs.readEntries(), []);
  });

  test('a kept pnpm package simply stays in package.json', () => {
    const dir = pnpmProject('pnpm-keep');
    const calls = [];
    const run = fakeRun(calls);
    const { entry } = ops.addProject({ specs: ['jsdom'], cwd: dir, run });
    const [receipt] = ops.keepEntries([entry], { run });
    assert.match(receipt.detail, /stays as a devDependency of .*pnpm-keep/);
    assert.deepEqual([calls.length, installs.readEntries()], [1, []]);
    assert.equal(readJson(path.join(dir, 'package.json')).devDependencies.jsdom, '^1.0.0');
    assert.equal(fs.existsSync(state('snapshots', entry.id)), false);
  });
});

describe('installs that stay', () => {
  beforeEach(reset);

  test('ckit deletes only an npx copy; anything else names its own removal command', () => {
    const cache = path.join(base, 'npx-cache');
    const env = { npm_config_cache: cache, npm_config_prefix: base, PATH: '' };
    const copy = path.join(cache, '_npx', 'fedcba9876543210');
    write(path.join(copy, 'package.json'), { _npx: { packages: ['cowsay'] } });
    write(path.join(copy, 'node_modules', 'cowsay', 'package.json'), { version: '1.0.0' });
    const npx = { kind: 'runner', tool: 'npx', family: 'npm', names: ['cowsay'] };
    const note = (fields = {}) => {
      const pending = { ...npx, specs: ['cowsay'], remove: null, where: null, ...fields };
      installs.savePending('toolu_n', SESSION, [pending]);
      return installs.settlePending('toolu_n')[0];
    };
    const pip = { kind: 'user', tool: 'pip install', family: 'pip', names: ['requests'] };
    const refused = ops.removeNote(
      note({ ...pip, specs: ['requests'], remove: 'pip uninstall -y requests' }),
      env,
    );
    assert.deepEqual(
      [refused.ok, refused.detail],
      [false, 'ckit cannot remove it; run `pip uninstall -y requests`'],
    );

    const done = ops.removeNote(note(), env);
    assert.equal(done.ok, true);
    assert.match(done.detail, /^deleted its npx copy \(\d/);
    assert.match(done.left[0], /npm's shared cache/);
    assert.equal(fs.existsSync(copy), false);
    assert.deepEqual(
      installs.readNotes().map((item) => item.kind),
      ['user'],
    );
    assert.equal(ops.removeNote(note(), env).detail, 'its npx copy was already gone');

    const precious = path.join(base, 'precious');
    write(path.join(precious, 'package.json'), { _npx: { packages: ['cowsay'] } });
    fs.symlinkSync(precious, copy);
    const linked = ops.removeNote(note(), env);
    assert.equal(linked.ok, false);
    assert.match(linked.detail, /left alone, not a plain folder/);
    assert.ok(fs.existsSync(path.join(precious, 'package.json')));
    assert.equal(installs.readNotes().length, 2);
  });
});
