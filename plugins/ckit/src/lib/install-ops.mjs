// Installs and removes what the user approved. Downloads go through a throwaway cache wherever the
// package manager allows it, so removing a temporary package leaves nothing of it behind.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_SPEC, packageName } from './install-rules.mjs';
import {
  actualPackages,
  dirSize,
  dropEntry,
  dropNote,
  exists,
  formatBytes,
  hashOf,
  INSTALLS_DIR,
  installedIn,
  installedVersion,
  isEntry,
  list,
  markSynced,
  newId,
  npxEntry,
  projectDrift,
  projectOf,
  readEntries,
  recordEvent,
  saveEntry,
  tilde,
  TOOLBOX,
  TOOLBOX_BIN,
  VIRTUAL_DIR,
} from './installs.mjs';
import { projectHash } from './root.mjs';

export class InstallError extends Error {}

// No update check either: with a fresh cache npm would ask the registry about itself on every run.
const QUIET = ['--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error'];
const LOCK_WAIT_MS = 120_000;
const LOCK_CLAIM_MS = 5_000;
const POLL_MS = 250;
const MAX_LISTED = 3;

const unique = (items) => [...new Set(items)];
const baseNames = (files) => files.map((file) => path.basename(file.path)).join(' and ');
const snapshotDir = (id) => path.join(INSTALLS_DIR, 'snapshots', id);
const refusal = (entry, detail) => ({ entry, ok: false, detail, left: [] });

// argv only, never a shell: a package name can then be nothing but an argument.
function spawnRun(command, args, { cwd }) {
  const run = spawnSync(command, args, { cwd, stdio: 'inherit', shell: false });
  if (run.error)
    throw Object.assign(new InstallError(`could not run ${command}: ${run.error.message}`), {
      notStarted: true,
    });
  return run.status ?? 1;
}

function checkSpecs(specs) {
  if (!specs.length) throw new InstallError('name the package to install');
  const bad = specs.filter((spec) => !PACKAGE_SPEC.test(spec));
  if (bad.length)
    throw new InstallError(`not an npm registry package (name or name@version): ${bad.join(' ')}`);
}

function withCache(id, action) {
  const cache = path.join(INSTALLS_DIR, 'tmp', id);
  fs.mkdirSync(cache, { recursive: true });
  try {
    return action(cache);
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

// One ckit run at a time per folder: each run names the temporary packages that must survive it,
// and a package that a concurrent run is adding would not be among them.
function withLock(name, action) {
  const lock = path.join(INSTALLS_DIR, 'locks', name);
  const deadline = Date.now() + LOCK_WAIT_MS;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!holderAlive(lock)) fs.rmSync(lock, { recursive: true, force: true });
      else if (Date.now() > deadline)
        throw new InstallError(
          'another ckit command is installing or removing here; try again in a moment',
        );
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
    }
  }
  try {
    fs.writeFileSync(path.join(lock, 'pid'), String(process.pid));
    return action();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

// A lock whose owner died is taken over; one without a pid yet belongs to a run that just started.
function holderAlive(lock) {
  let pid = 0;
  let age = Infinity;
  try {
    age = Date.now() - fs.statSync(lock).mtimeMs;
    pid = Number(fs.readFileSync(path.join(lock, 'pid'), 'utf8'));
  } catch {
    // no pid file yet, or the lock has just been released
  }
  if (!pid) return age < LOCK_CLAIM_MS;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// Copies a manifest aside before a package manager may touch it, so the exact bytes can come back.
function track(id, file, copy) {
  const before = hashOf(file);
  if (before) {
    fs.mkdirSync(snapshotDir(id), { recursive: true });
    fs.copyFileSync(file, path.join(snapshotDir(id), String(copy)));
  }
  return { path: file, before, copy };
}

function putBack(id, file) {
  if (file.before) fs.copyFileSync(path.join(snapshotDir(id), String(file.copy)), file.path);
  else fs.rmSync(file.path, { force: true });
}

const npmManifests = ({ dir, root }) =>
  unique([
    path.join(dir, 'package.json'),
    path.join(root, 'package.json'),
    path.join(root, 'package-lock.json'),
    path.join(root, 'npm-shrinkwrap.json'),
  ]);

// Runs from the root: inside a workspace package npm changes only that package's own subtree and
// would leave a hoisted temporary package behind. Any manifest it rewrites anyway is put back.
function npmUnsaved(id, project, args, run) {
  const files = npmManifests(project).map((file, copy) => track(id, file, copy));
  try {
    const status = withCache(id, (cache) =>
      run('npm', [args[0], '--no-save', '--cache', cache, ...QUIET, ...args.slice(1)], {
        cwd: project.root,
      }),
    );
    const rewritten = files.filter((file) => hashOf(file.path) !== file.before);
    rewritten.forEach((file) => putBack(id, file));
    return { status, rewritten };
  } finally {
    fs.rmSync(snapshotDir(id), { recursive: true, force: true });
  }
}

const projectEntries = ({ root, manager }) =>
  readEntries().filter(
    (entry) => entry.kind === 'project' && entry.manager === manager && entry.root === root,
  );

// Other temporary packages are named again on every npm run; unnamed, npm would prune them.
const exactSpecs = (entries) =>
  entries.flatMap((entry) =>
    entry.names
      .filter((name) => installedIn(entry, name))
      .map((name) => {
        const spec = `${name}@${entry.versions?.[name]}`;
        return typeof entry.versions?.[name] === 'string' && PACKAGE_SPEC.test(spec) ? spec : name;
      }),
  );

// Strictly later than every entry so far: pnpm entries are undone newest first.
function stamp() {
  const latest = Date.parse(readEntries().at(-1)?.at);
  return new Date(latest >= Date.now() ? latest + 1 : Date.now()).toISOString();
}

// Recorded before the package manager runs, so an install that is cut short is still on the ledger.
const begin = (fields) =>
  saveEntry({
    id: newId(),
    ...fields,
    added: [],
    versions: {},
    bytes: 0,
    at: stamp(),
    kept: false,
    interrupted: true,
  });

function finish(entry, root, bytes) {
  const versions = Object.fromEntries(
    entry.names.map((name) => [name, installedIn(entry, name)]).filter(([, version]) => version),
  );
  const outer = entry.added.filter(
    (key) => !entry.added.some((other) => key.startsWith(`${other}/`)),
  );
  const saved = saveEntry({
    ...entry,
    versions,
    bytes: bytes ?? outer.reduce((sum, key) => sum + dirSize(path.join(root, key)), 0),
    interrupted: false,
  });
  recordEvent(saved.session, { type: 'add', names: saved.names, bytes: saved.bytes });
  return saved;
}

// A package manager that could not even start has installed nothing, so its entry goes again.
function recorded(entry, action) {
  try {
    return action();
  } catch (error) {
    if (error.notStarted) dropEntry(entry);
    throw error;
  }
}

function nothingInstalled(entry, manager, status) {
  dropEntry(entry);
  throw new InstallError(`${manager} exited with ${status}; nothing was installed`);
}

const failure = (manager, status) =>
  status === 0
    ? []
    : [`${manager} exited with ${status}; what it did install is recorded and will be removed`];

function heldTool(spec) {
  const name = packageName(spec);
  const held = installedVersion(TOOLBOX, name);
  const wanted = spec.slice(name.length + 1);
  if (held && wanted && wanted !== held)
    throw new InstallError(
      `${name} ${held} is already in ckit's tool folder; use it, or run \`ckit installs remove ${name}\` first`,
    );
  return Boolean(held);
}

// A command-line tool goes into ckit's own folder, never into the user's global packages. It is
// saved in that folder's package.json: npm would prune an unsaved tool on the next install.
export function addTool({ specs, why = '', session = null, run = spawnRun }) {
  checkSpecs(specs);
  return withLock('toolbox', () => {
    const wanted = specs.filter((spec) => !heldTool(spec));
    const skipped = specs.filter((spec) => !wanted.includes(spec)).map(packageName);
    if (!wanted.length) return { entry: null, skipped, warnings: [], failed: false };
    fs.mkdirSync(TOOLBOX, { recursive: true });
    if (!exists(path.join(TOOLBOX, 'package.json')))
      fs.writeFileSync(
        path.join(TOOLBOX, 'package.json'),
        `${JSON.stringify({ name: 'ckit-toolbox', private: true }, null, 2)}\n`,
      );
    const entry = begin({
      kind: 'tool',
      manager: 'npm',
      dir: TOOLBOX,
      names: wanted.map(packageName),
      specs: wanted,
      why,
      session,
    });
    const before = actualPackages(TOOLBOX);
    const bins = new Set(list(TOOLBOX_BIN));
    const status = recorded(entry, () =>
      withCache(entry.id, (cache) =>
        run(
          'npm',
          ['install', '--prefix', TOOLBOX, '--cache', cache, ...QUIET, '--save-exact', ...wanted],
          { cwd: TOOLBOX },
        ),
      ),
    );
    const added = [...actualPackages(TOOLBOX)].filter((key) => !before.has(key));
    if (status !== 0 && !added.length) nothingInstalled(entry, 'npm', status);
    const newBins = list(TOOLBOX_BIN).filter((bin) => !bins.has(bin));
    return {
      entry: finish({ ...entry, added, bins: newBins }, TOOLBOX),
      skipped,
      warnings: failure('npm', status),
      failed: status !== 0,
    };
  });
}

// A package the project must resolve goes into its node_modules, without becoming a dependency.
export function addProject({
  specs,
  why = '',
  session = null,
  cwd = process.cwd(),
  run = spawnRun,
}) {
  checkSpecs(specs);
  const project = projectOf(cwd);
  if (!project)
    throw new InstallError(
      'no package.json here; --project installs into the package that owns the current directory',
    );
  if (!project.modules)
    throw new InstallError(
      `the dependencies of ${project.label} are not installed, so nothing can be added temporarily`,
    );
  if (project.manager !== 'npm' && project.manager !== 'pnpm')
    throw new InstallError(
      `--project supports npm and pnpm projects; ${project.label} uses ${project.manager ?? 'an unknown package manager'}`,
    );
  return withLock(projectHash(project.root), () => {
    const names = specs.map(packageName);
    const present = names.filter((name) => installedIn(project, name));
    if (present.length)
      throw new InstallError(
        `${present.join(', ')} is already installed in ${project.label}; use it`,
      );
    const drift = projectDrift(project);
    if (drift) throw new InstallError(`in ${project.label}, ${drift}; nothing was installed`);
    const entry = begin({
      kind: 'project',
      manager: project.manager,
      dir: project.dir,
      root: project.root,
      label: project.label,
      names,
      specs,
      why,
      session,
    });
    return recorded(entry, () =>
      project.manager === 'npm' ? addNpm(project, entry, run) : addPnpm(project, entry, run),
    );
  });
}

function addNpm(project, entry, run) {
  const before = actualPackages(project.root);
  const others = projectEntries(project).filter((other) => other.id !== entry.id);
  const { status, rewritten } = npmUnsaved(
    entry.id,
    project,
    ['install', ...exactSpecs(others), ...entry.specs],
    run,
  );
  const added = [...actualPackages(project.root)].filter((key) => !before.has(key));
  if (status !== 0 && !added.length) nothingInstalled(entry, 'npm', status);
  const warnings = failure('npm', status);
  if (rewritten.length)
    warnings.push(
      `npm rewrote ${baseNames(rewritten)} despite --no-save; the original bytes were put back`,
    );
  return {
    entry: finish({ ...entry, added }, project.root),
    skipped: [],
    warnings,
    failed: status !== 0,
  };
}

// pnpm has no --no-save, so the manifests are copied aside and put back when the package goes.
function addPnpm(project, entry, run) {
  const workspaceRoot = exists(path.join(project.dir, 'pnpm-workspace.yaml'));
  const files = unique([
    path.join(project.dir, 'package.json'),
    path.join(project.root, 'pnpm-lock.yaml'),
    path.join(project.root, 'pnpm-workspace.yaml'),
  ]).map((file, copy) => track(entry.id, file, copy));
  const opened = saveEntry({ ...entry, workspaceRoot, files });
  const store = virtualStore(project.root);
  const before = new Set(list(store));
  const status = run('pnpm', ['add', '-D', ...(workspaceRoot ? ['-w'] : []), ...entry.specs], {
    cwd: project.dir,
  });
  if (status !== 0 && !entry.names.some((name) => installedVersion(project.dir, name))) {
    files
      .filter((file) => hashOf(file.path) !== file.before)
      .forEach((file) => putBack(entry.id, file));
    nothingInstalled(entry, 'pnpm', status);
  }
  const made = list(store).filter((name) => !before.has(name));
  const bytes = made.reduce((sum, name) => sum + dirSize(path.join(store, name)), 0);
  const tracked = files.map((file) => ({ ...file, after: hashOf(file.path) }));
  const virtual = made.filter((name) => VIRTUAL_DIR.test(name));
  return {
    entry: finish({ ...opened, files: tracked, virtual }, project.root, bytes),
    skipped: [],
    warnings: failure('pnpm', status),
    failed: status !== 0,
  };
}

const virtualStore = (root) => path.join(root, 'node_modules', '.pnpm');
const VIRTUAL_PACKAGE =
  /^((?:@[a-z0-9][\w.-]*\+)?[a-z0-9][\w.-]*)@(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?)(?:_.*)?$/i;

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// `pnpm remove` only unlinks: the package stays in node_modules/.pnpm as a cache for days, and the
// store cannot free it meanwhile. What this entry brought goes, unless a lockfile still names it.
function dropVirtual({ root, virtual = [] }) {
  const store = virtualStore(root);
  const installed = readText(path.join(store, 'lock.yaml'));
  const wanted = readText(path.join(root, 'pnpm-lock.yaml')) ?? '';
  return virtual.filter((name) => {
    const dir = path.join(store, name);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
    const [, pkg, version] = VIRTUAL_PACKAGE.exec(name) ?? [];
    const ids = pkg
      ? [`${pkg.replace('+', '/')}@${version}`, `${pkg.replace('+', '/')}/${version}`]
      : [];
    const named = (text) => ids.some((id) => text.includes(id));
    if (!pkg || installed === null || named(installed) || named(wanted)) return true;
    fs.rmSync(dir, { recursive: true, force: true });
    return false;
  });
}

// What an entry brought along and is still on disk: another temporary install needs it, so it is
// handed over to that one (npm would otherwise call it foreign); with none left, it is reported.
function leftBehind(entry, root, heirs) {
  const stuck = entry.added.filter((key) => exists(path.join(root, key)));
  if (!stuck.length) return [];
  const heir = heirs().at(-1);
  if (heir) {
    saveEntry({ ...heir, added: unique([...heir.added, ...stuck]) });
    return [];
  }
  const names = stuck.slice(0, MAX_LISTED).map((key) => key.replace(/^node_modules\//, ''));
  const more = stuck.length > MAX_LISTED ? `, +${stuck.length - MAX_LISTED} more` : '';
  return [`${names.join(', ')}${more} is still in ${tilde(path.join(root, 'node_modules'))}`];
}

function settle(entry, { remaining, status = 0, session, detail = '', left = [], root, heirs }) {
  if (remaining.length)
    return refusal(
      entry,
      `${remaining.join(', ')} is still installed${status ? ` (the package manager exited with ${status})` : ''}`,
    );
  const stuck = root ? leftBehind(entry, root, heirs) : [];
  dropEntry(entry);
  recordEvent(session ?? entry.session, {
    type: 'remove',
    names: entry.names,
    bytes: entry.bytes ?? 0,
  });
  return { entry, ok: true, detail, left: [...left, ...stuck] };
}

function removeTools(entries, run, session) {
  const ids = new Set(entries.map((entry) => entry.id));
  const staying = () => readEntries().filter((e) => e.kind === 'tool' && !ids.has(e.id));
  const shared = new Set(staying().flatMap((entry) => entry.names));
  const held = (name) => !shared.has(name) && installedVersion(TOOLBOX, name);
  const names = unique(entries.flatMap((entry) => entry.names)).filter(held);
  const status = names.length
    ? withCache(newId(), (cache) =>
        run('npm', ['uninstall', '--prefix', TOOLBOX, '--cache', cache, ...QUIET, ...names], {
          cwd: TOOLBOX,
        }),
      )
    : 0;
  return entries.map((entry) =>
    settle(entry, {
      remaining: entry.names.filter(held),
      status,
      session,
      detail:
        "removed from ckit's tool folder; its download cache was deleted right after the install",
      root: TOOLBOX,
      heirs: staying,
    }),
  );
}

// npm puts node_modules back to what the lockfile lists plus whatever is named again, so the
// packages that stay are named and the ones that go are simply left out.
function removeNpm(entries, run, session) {
  const [{ root }] = entries;
  const ids = new Set(entries.map((entry) => entry.id));
  const staying = () =>
    projectEntries({ root, manager: 'npm' }).filter((other) => !ids.has(other.id));
  const present = (entry) => entry.names.filter((name) => installedIn(entry, name));
  const names = unique(entries.flatMap(present));
  let status = 0;
  let rewritten = [];
  if (names.length) {
    const drift = projectDrift({ manager: 'npm', root });
    if (drift)
      return entries.map((entry) =>
        refusal(
          entry,
          `left in place: in ${entry.label}, ${drift}. Run \`npm uninstall --no-save ${entry.names.join(' ')}\` in ${tilde(root)} yourself when that is fine`,
        ),
      );
    const carried = exactSpecs(staying());
    const args = carried.length ? ['install', ...carried] : ['uninstall', ...names];
    ({ status, rewritten } = npmUnsaved(newId(), { dir: root, root }, args, run));
  }
  const note = rewritten.length
    ? ` (npm rewrote ${baseNames(rewritten)}; the original bytes were put back)`
    : '';
  return entries.map((entry) =>
    settle(entry, {
      remaining: present(entry),
      status,
      session,
      detail: `removed from node_modules of ${entry.label}; package.json and the lockfile are untouched${note}; its download cache was deleted right after the install`,
      root,
      heirs: staying,
    }),
  );
}

function removePnpm(entry, run, session) {
  const { dir, root, label } = entry;
  const files = entry.files ?? [];
  const present = () => entry.names.filter((name) => installedVersion(dir, name));
  // Read before pnpm runs: it rewrites these files, and only one nobody edited may be put back.
  const untouched = files.filter((file) => 'after' in file && hashOf(file.path) === file.after);
  let status = 0;
  if (present().length) {
    const drift = projectDrift({ manager: 'pnpm', root });
    if (drift)
      return refusal(
        entry,
        `left in place: in ${label}, ${drift}. Run \`pnpm remove ${entry.names.join(' ')}\` in ${tilde(dir)} yourself when that is fine`,
      );
    const flags = entry.workspaceRoot ? ['-w'] : [];
    status = run('pnpm', ['remove', ...flags, ...present()], { cwd: dir });
  }
  if (present().length) return settle(entry, { remaining: present(), status, session });
  untouched.forEach((file) => putBack(entry.id, file));
  markSynced(root);
  const cached = dropVirtual(entry);
  const restored = untouched.filter((file) => file.before !== file.after);
  const edited = files.filter((file) => hashOf(file.path) !== file.before);
  const detail = [
    `removed from node_modules of ${label}`,
    restored.length ? `${baseNames(restored)} restored byte for byte` : '',
    edited.length
      ? `${baseNames(edited)} was edited after the install, so ckit left it as pnpm wrote it (check \`git diff\`)`
      : '',
  ]
    .filter(Boolean)
    .join('; ');
  return settle(entry, {
    remaining: [],
    status,
    session,
    detail,
    left: [
      ...(cached.length
        ? [
            `${cached.slice(0, MAX_LISTED).join(', ')}${cached.length > MAX_LISTED ? `, +${cached.length - MAX_LISTED} more` : ''} is still in ${tilde(virtualStore(root))}: a lockfile names it, or ckit could not tell, so it was left for pnpm to clear`,
          ]
        : []),
      `pnpm's shared store still holds the downloaded files (about ${formatBytes(entry.bytes)}); \`pnpm store prune\` frees them, together with every other package no project uses any more`,
    ],
  });
}

// One receipt per entry: whether it is gone, what was restored and what is still on disk.
export function removeEntries(entries, { run = spawnRun, session = null } = {}) {
  const valid = entries.filter(isEntry);
  const receipts = [];
  const attempt = (group, lock, action) => {
    try {
      receipts.push(...withLock(lock, action));
    } catch (error) {
      if (!(error instanceof InstallError)) throw error;
      receipts.push(...group.map((entry) => refusal(entry, error.message)));
    }
  };
  const tools = valid.filter((entry) => entry.kind === 'tool');
  if (tools.length) attempt(tools, 'toolbox', () => removeTools(tools, run, session));
  const projects = valid.filter((entry) => entry.kind === 'project');
  for (const root of unique(projects.map((entry) => entry.root))) {
    const group = projects.filter((entry) => entry.root === root);
    // Newest first for pnpm: each entry's copy of the manifests is what the one before it left.
    const newestFirst = [...group].sort((a, b) => String(b.at).localeCompare(String(a.at)));
    attempt(group, projectHash(root), () =>
      group[0].manager === 'npm'
        ? removeNpm(group, run, session)
        : newestFirst.map((entry) => removePnpm(entry, run, session)),
    );
  }
  return receipts;
}

function keepTool(entry, why) {
  saveEntry({ ...entry, kept: true, keptAt: new Date().toISOString(), keptWhy: why });
  return { ok: true, detail: "stays in ckit's tool folder for later sessions" };
}

// Saving prunes the other temporary packages of this project, so they are installed again after.
function keepNpm(entry, run) {
  const others = projectEntries(entry).filter(
    (other) => other.id !== entry.id && other.names.some((name) => installedIn(other, name)),
  );
  const carried = exactSpecs(others);
  const status = run('npm', ['install', '--save-dev', ...QUIET, ...exactSpecs([entry])], {
    cwd: entry.dir,
  });
  if (status !== 0)
    return { ok: false, detail: `npm exited with ${status}; it is still a temporary install` };
  dropEntry(entry);
  const gone = () =>
    others.filter((other) => !other.names.some((name) => installedIn(other, name)));
  const left = [];
  if (gone().length) {
    npmUnsaved(newId(), entry, ['install', ...carried], run);
    const lost = gone();
    lost.forEach(dropEntry);
    if (lost.length)
      left.push(
        `npm removed the other temporary packages while saving and they could not be put back: ${lost.flatMap((other) => other.names).join(', ')}; install them again if they are still needed`,
      );
  }
  return {
    ok: true,
    detail: `saved as a devDependency of ${entry.label} (package.json and the lockfile changed)`,
    left,
  };
}

// Keeping is the user's decision; the session guard has already asked by the time this runs.
export function keepEntries(entries, { why = '', run = spawnRun, session = null } = {}) {
  return entries.filter(isEntry).map((entry) => {
    let result;
    if (!entry.names.some((name) => installedIn(entry, name))) {
      dropEntry(entry);
      result = { ok: false, detail: 'it is no longer installed, so there is nothing to keep' };
    } else if (entry.kind === 'tool') result = keepTool(entry, why);
    else
      result = withLock(projectHash(entry.root), () => {
        if (entry.manager === 'npm') return keepNpm(entry, run);
        dropEntry(entry);
        return {
          ok: true,
          detail: `stays as a devDependency of ${entry.label} (package.json and pnpm-lock.yaml keep the change)`,
        };
      });
    if (result.ok) recordEvent(session ?? entry.session, { type: 'keep', names: entry.names });
    return { entry, left: [], ...result };
  });
}

// Only an npx copy is ckit's to delete; for anything else the note names the command to run.
export function removeNote(note, env = process.env) {
  if (note.kind !== 'runner' || note.family !== 'npm')
    return {
      note,
      ok: false,
      detail: `ckit cannot remove it${note.remove ? `; run \`${note.remove}\`` : ''}`,
      left: [],
    };
  const dir = npxEntry(note.specs, env);
  // A link in place of the folder could point anywhere, so only a real directory is deleted.
  if (dir && !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
    return { note, ok: false, detail: `left alone, not a plain folder: ${tilde(dir)}`, left: [] };
  dropNote(note);
  if (!dir) return { note, ok: true, detail: 'its npx copy was already gone', left: [] };
  const bytes = dirSize(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return {
    note,
    ok: true,
    detail: `deleted its npx copy (${formatBytes(bytes)})`,
    left: [
      "the downloaded archives stay in npm's shared cache; `npm cache clean --force` empties all of it",
    ],
  };
}
