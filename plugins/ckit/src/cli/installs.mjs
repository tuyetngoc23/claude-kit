// `ckit installs add|list|remove|keep`: installs for one run and removes it again afterwards.
// Asking the user is the session guard's job: it reads the same command line before this runs.
import path from 'node:path';
import {
  addProject,
  addTool,
  InstallError,
  keepEntries,
  removeEntries,
  removeNote,
} from '../lib/install-ops.mjs';
import { managedCall, packageName } from '../lib/install-rules.mjs';
import {
  dirSize,
  dropNote,
  formatBytes,
  leftovers,
  npxEntry,
  readEntries,
  readNotes,
  temporaryEntries,
  tilde,
  TOOLBOX_BIN,
  unreadableEntries,
} from '../lib/installs.mjs';
import { sessionIdFromEnv } from '../lib/root.mjs';
import { rerunUnderGuard } from './rerun.mjs';

const USAGE = `usage: ckit installs add [--project] <pkg...> --why "<reason>"   install for this task only
       ckit installs list                                         what ckit installed and what stays
       ckit installs remove [<name>...] [--orphans] [--forget]    remove this session's temporary installs
                                                                  (outside a session: all of them)
       ckit installs keep <name>... --why "<reason>"              keep a temporary install (the user decides)

  --project   install into the node_modules of the package that owns the current directory (npm, pnpm)
  --orphans   also remove temporary installs that ended sessions left behind
  --forget    only drop a recorded install from the list; nothing is removed from disk
`;
const FLAGS = {
  add: ['--project', '--why', '--session'],
  keep: ['--why', '--session'],
  remove: ['--orphans', '--forget', '--session'],
  list: ['--session'],
};
const SESSION = /^[\w-]{8,64}$/;

const say = (text) => process.stdout.write(`${text}\n`);
const fail = (text) => process.stderr.write(`install-guard: ${text}\n`);
const named = (item, names) => item.names.some((name) => names.includes(name));
const unique = (entries) => [...new Map(entries.map((entry) => [entry.id, entry])).values()];

export function run(argv) {
  const call = managedCall(['installs', ...argv].map((text) => ({ text })));
  if (call.flags.has('--help') || call.flags.has('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!Object.hasOwn(FLAGS, call.action)) {
    process.stderr.write(USAGE);
    return 2;
  }
  const unknown = [...call.flags].find((flag) => !FLAGS[call.action].includes(flag));
  if (unknown) {
    fail(`unknown option "${unknown}" for \`ckit installs ${call.action}\``);
    return 2;
  }
  const session = SESSION.test(call.session) ? call.session : sessionIdFromEnv();
  const words = call.words.map((word) => word.text);
  try {
    if (call.action === 'add') return add(call, words, session, argv);
    if (call.action === 'keep') return keep(call, words, session, argv);
    if (call.action === 'remove') return remove(call, words, session, argv);
    return list(session);
  } catch (error) {
    if (!(error instanceof InstallError)) throw error;
    fail(error.message);
    return 1;
  }
}

function add(call, specs, session, argv) {
  if (!specs.length) {
    fail('name the package to install');
    return 2;
  }
  const guarded = rerunUnderGuard('installs', argv, { label: 'install', sessionId: session });
  if (guarded !== null) return guarded;
  const options = { specs, why: call.why, session };
  const { entry, skipped, warnings, failed } = call.flags.has('--project')
    ? addProject(options)
    : addTool(options);
  if (skipped.length) say(`install-guard: already in ckit's tool folder: ${skipped.join(', ')}`);
  if (entry) {
    const where = entry.kind === 'tool' ? "ckit's tool folder" : `node_modules of ${entry.label}`;
    say(
      `install-guard: installed ${title(entry)} temporarily (${formatBytes(entry.bytes)}) into ${where}.`,
    );
    if (entry.kind === 'tool') sayCommands(entry);
    else if (entry.manager === 'pnpm')
      say(
        '  package.json and pnpm-lock.yaml were edited; `ckit installs remove` puts them back byte for byte.',
      );
    else say('  package.json and the lockfile are unchanged.');
    say('  When the run is over: `ckit installs remove`.');
  }
  for (const warning of warnings) say(`  warning: ${warning}`);
  return failed ? 1 : 0;
}

// A session started before the tool folder existed does not have it on PATH yet.
function sayCommands(entry) {
  if (!entry.bins?.length) return;
  const onPath = String(process.env.PATH ?? '')
    .split(path.delimiter)
    .includes(TOOLBOX_BIN);
  say(
    onPath
      ? `  commands: ${entry.bins.join(', ')}`
      : `  commands (not on PATH in this shell, run by full path): ${entry.bins.map((bin) => path.join(TOOLBOX_BIN, bin)).join(', ')}`,
  );
}

function keep(call, names, session, argv) {
  if (!names.length) {
    fail('name what to keep');
    return 2;
  }
  const wanted = names.map(packageName);
  const entries = temporaryEntries().filter((entry) => named(entry, wanted));
  if (!entries.length) {
    fail(`nothing temporary is named ${wanted.join(', ')}; see \`ckit installs list\``);
    return 1;
  }
  // Saving into an npm project runs a full `npm install`, which is heavy like any other.
  if (entries.some((entry) => entry.kind === 'project' && entry.manager === 'npm')) {
    const guarded = rerunUnderGuard('installs', argv, { label: 'install', sessionId: session });
    if (guarded !== null) return guarded;
  }
  const receipts = keepEntries(entries, { why: call.why, session });
  for (const receipt of receipts) {
    say(
      `install-guard: ${receipt.ok ? 'kept' : 'NOT kept'} ${receipt.entry.names.join(', ')}: ${receipt.detail}`,
    );
    for (const text of receipt.left) say(`  note: ${text}`);
  }
  return receipts.every((receipt) => receipt.ok) ? 0 : 1;
}

function remove(call, names, session, argv) {
  const wanted = names.map(packageName);
  const notes = readNotes().filter((note) => named(note, wanted));
  if (call.flags.has('--forget')) return forget(wanted, notes);
  const orphans = leftovers(session);
  const mine = session ? temporaryEntries(session) : temporaryEntries();
  const kept = readEntries().filter((entry) => entry.kept);
  const reachable = unique([...mine, ...orphans, ...kept]);
  const entries = wanted.length
    ? reachable.filter((entry) => named(entry, wanted))
    : call.flags.has('--orphans')
      ? unique([...mine, ...orphans])
      : mine;
  // Taking a package out of a project makes npm or pnpm go over the whole tree again.
  if (entries.some((entry) => entry.kind === 'project')) {
    const guarded = rerunUnderGuard('installs', argv, { label: 'install', sessionId: session });
    if (guarded !== null) return guarded;
  }
  const others = temporaryEntries().filter(
    (entry) => named(entry, wanted) && !reachable.some((item) => item.id === entry.id),
  );
  for (const entry of others)
    say(
      `install-guard: left ${entry.names.join(', ')} alone: session ${String(entry.session).slice(0, 8)} installed it and is still running.`,
    );
  if (!entries.length && !notes.length) {
    if (wanted.length && !others.length)
      fail(`nothing installed through ckit is named ${wanted.join(', ')}`);
    else if (!wanted.length) say('install-guard: nothing to remove.');
    return wanted.length ? 1 : 0;
  }
  const receipts = [
    ...removeEntries(entries, { session }),
    ...notes.map((note) => removeNote(note)),
  ];
  receipts.forEach(sayRemoval);
  if (receipts.every((receipt) => receipt.ok && !receipt.left.length))
    say('install-guard: nothing of it is left on this machine.');
  return receipts.every((receipt) => receipt.ok) ? 0 : 1;
}

function sayRemoval({ entry, note, ok, detail, left }) {
  const what = entry
    ? `${entry.names.join(', ')} (${formatBytes(entry.bytes)})`
    : `\`${[note.tool, ...note.specs].join(' ')}\``;
  say(`install-guard: ${ok ? 'removed' : 'NOT removed'} ${what}: ${detail}`);
  for (const text of left) say(`  still on disk: ${text}`);
  if (note && !ok)
    say(
      `  once it is gone, drop it from the list: \`ckit installs remove ${note.names[0] ?? ''} --forget\``,
    );
}

function forget(wanted, notes) {
  if (!notes.length) {
    fail(
      wanted.length
        ? `no recorded install is named ${wanted.join(', ')}`
        : 'name what to forget: `ckit installs remove <name> --forget`',
    );
    return wanted.length ? 1 : 2;
  }
  for (const note of notes) {
    dropNote(note);
    say(
      `install-guard: dropped \`${[note.tool, ...note.specs].join(' ')}\` from the list; nothing was removed from disk.`,
    );
  }
  return 0;
}

function list(session) {
  const entries = readEntries();
  const notes = readNotes();
  const broken = unreadableEntries();
  if (!entries.length && !notes.length && !broken.length) {
    say('install-guard: nothing installed through ckit.');
    return 0;
  }
  const temporary = entries.filter((entry) => !entry.kept);
  const kept = entries.filter((entry) => entry.kept);
  const orphaned = new Set(leftovers(session).map((entry) => entry.id));
  if (temporary.length)
    say('install-guard: temporary, removed after the run (`ckit installs remove`)');
  for (const entry of temporary) {
    const owner =
      entry.session && entry.session === session
        ? 'this session'
        : orphaned.has(entry.id)
          ? 'left behind by an earlier session (`ckit installs remove --orphans`)'
          : `session ${String(entry.session).slice(0, 8)}`;
    say(`  ${describe(entry)} · ${owner}${entry.why ? ` · why: "${entry.why}"` : ''}`);
  }
  if (kept.length) say('install-guard: kept at your request (`ckit installs remove <name>`)');
  for (const entry of kept)
    say(
      `  ${describe(entry)} · since ${String(entry.keptAt).slice(0, 10)}${entry.keptWhy ? ` · "${entry.keptWhy}"` : ''}`,
    );
  if (notes.length)
    say('install-guard: stays on this machine, approved by you (ckit does not remove these)');
  for (const note of notes) say(`  ${describeNote(note)}`);
  if (broken.length) say(`install-guard: ignored unreadable ledger files: ${broken.join(', ')}`);
  return 0;
}

const title = (entry) =>
  entry.names
    .map((name) => (entry.versions?.[name] ? `${name}@${entry.versions[name]}` : name))
    .join(', ');

function describe(entry) {
  const where =
    entry.kind === 'tool'
      ? `tool${entry.bins?.length ? ` (commands: ${entry.bins.join(', ')})` : ''}`
      : `${entry.label} (${entry.manager})`;
  const state = entry.interrupted ? ' · the install was interrupted' : '';
  return `${title(entry)} · ${where} · ${formatBytes(entry.bytes)}${state}`;
}

function describeNote(note) {
  const what = `\`${[note.tool, ...note.specs].join(' ')}\``;
  if (note.kind === 'runner' && note.family === 'npm') {
    const copy = npxEntry(note.specs);
    return copy
      ? `${what} · ${formatBytes(dirSize(copy))} in ${tilde(copy)} · remove: \`ckit installs remove ${note.names[0]}\``
      : `${what} · its npx copy is gone (\`ckit installs remove ${note.names[0]} --forget\`)`;
  }
  const where = note.where ? ` · in ${note.where}` : '';
  return `${what}${where}${note.remove ? ` · remove: \`${note.remove}\`` : ' · ckit knows no way to remove it'}`;
}
