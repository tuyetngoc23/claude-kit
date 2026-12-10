// Run: node --test src/lib/session-queue-watch.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-queue-watch-')));
const root = path.join(base, 'repo');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
const FILES = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/gone.ts'];
const HEAD = (file) => `export const x = '${file}';\n`;
for (const file of FILES) fs.writeFileSync(path.join(root, file), HEAD(file));
const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
git('init', '-q', '-b', 'work');
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
git('add', '.');
git('commit', '-q', '-m', 'init');

// ckit reads its root and its state directory once, when its modules load.
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const queue = await import('./session-queue.mjs');
const watch = await import('./session-queue-watch.mjs');
const { baselineFile, readAbsent, readManifest, recordChanges, saveBaseline, sessionDir } =
  await import('./manifest.mjs');

const A = 'aaaaaaaa-0000-0000-0000-000000000000';
const B = 'bbbbbbbb-0000-0000-0000-000000000000';
after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  fs.rmSync(queue.TICKETS_DIR, { recursive: true, force: true });
  fs.rmSync(watch.WATCH_DIR, { recursive: true, force: true });
  for (const id of [A, B]) fs.rmSync(sessionDir(id), { recursive: true, force: true });
  git('reset', '-q', '--hard', 'HEAD');
  git('clean', '-fdq');
});

const file = (rel) => path.join(root, rel);
const read = (rel) => fs.readFileSync(file(rel), 'utf8');
// What an edit of a session leaves behind: the baseline, the change and the record of it.
const change = (id, rel, text = `// ${id[0]}\n`) => {
  saveBaseline(id, rel);
  fs.appendFileSync(file(rel), text);
  recordChanges(id, [rel]);
};
const open = (id = 'toolu_1', about = {}) => watch.openWatch(id, { sessionId: B, ...about });
const close = (id = 'toolu_1', sessionId = B) => {
  const seen = watch.closeWatch(id, sessionId);
  const found = { rels: [...seen.rels].sort(), touched: seen.touched };
  seen.done();
  return found;
};

describe('openWatch', () => {
  test("notes every changed file, and keeps the content of those that are not this session's alone", () => {
    change(A, 'src/a.ts');
    change(B, 'src/b.ts');
    fs.writeFileSync(file('src/new.ts'), 'export {};\n');
    fs.rmSync(file('src/gone.ts'));
    assert.equal(open(), true);
    const noted = JSON.parse(fs.readFileSync(watch.watchFile('toolu_1'), 'utf8'));
    assert.deepEqual(Object.keys(noted.dirty).sort(), [
      'src/a.ts',
      'src/b.ts',
      'src/gone.ts',
      'src/new.ts',
    ]);
    assert.equal(noted.dirty['src/gone.ts'], 0);
    assert.deepEqual(Object.keys(noted.copies).sort(), ['src/a.ts', 'src/new.ts']);
    const copy = path.join(watch.WATCH_DIR, 'toolu_1', String(noted.copies['src/a.ts']));
    assert.equal(fs.readFileSync(copy, 'utf8'), read('src/a.ts'));
    assert.deepEqual(noted.offsets, { [A]: 'src/a.ts\n'.length });
  });

  test('a call id it cannot use as a file name, or no session, is not watched', () => {
    assert.equal(open('../x'), false);
    assert.equal(open(''), false);
    assert.equal(watch.openWatch('toolu_1', { sessionId: 'nobody' }), false);
    assert.equal(fs.existsSync(watch.WATCH_DIR), false);
  });

  test('what an earlier watch left behind is cleared after a day', () => {
    open('toolu_old');
    fs.mkdirSync(path.join(watch.WATCH_DIR, 'toolu_old'));
    const then = new Date(Date.now() - 25 * 3_600_000);
    for (const name of fs.readdirSync(watch.WATCH_DIR))
      fs.utimesSync(path.join(watch.WATCH_DIR, name), then, then);
    open('toolu_new');
    assert.deepEqual(fs.readdirSync(watch.WATCH_DIR), ['toolu_new.json']);
  });
});

describe('closeWatch', () => {
  test('finds what changed in between: edited, new, deleted and restored files', () => {
    change(B, 'src/b.ts');
    fs.writeFileSync(file('src/kept.ts'), 'export {};\n');
    open();
    fs.appendFileSync(file('src/a.ts'), '// generated\n');
    fs.writeFileSync(file('src/new.ts'), 'export {};\n');
    fs.rmSync(file('src/gone.ts'));
    fs.writeFileSync(file('src/b.ts'), HEAD('src/b.ts'));
    const seen = close();
    assert.deepEqual(seen.rels, ['src/a.ts', 'src/b.ts', 'src/gone.ts', 'src/new.ts']);
    assert.deepEqual(seen.touched, []);
    // What the files were before the command is the session's baseline from here on.
    assert.equal(fs.readFileSync(baselineFile(B, 'src/a.ts'), 'utf8'), HEAD('src/a.ts'));
    assert.equal(fs.readFileSync(baselineFile(B, 'src/gone.ts'), 'utf8'), HEAD('src/gone.ts'));
    assert.ok(readAbsent(B).has('src/new.ts'));
    assert.equal(fs.existsSync(watch.watchFile('toolu_1')), false);
    assert.equal(fs.existsSync(path.join(watch.WATCH_DIR, 'toolu_1')), false);
  });

  test('a file written again with the same content, or committed meanwhile, did not change', () => {
    change(A, 'src/a.ts');
    change(A, 'src/c.ts');
    open();
    fs.writeFileSync(file('src/a.ts'), read('src/a.ts'));
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file('src/a.ts'), later, later);
    git('commit', '-q', '-m', 'c', '--', 'src/c.ts');
    assert.deepEqual(close(), { rels: [], touched: [] });
  });

  test('a changed file that holds the work of another session is named, with what it was', () => {
    change(A, 'src/a.ts', '// work of a\n');
    const before = read('src/a.ts');
    open();
    fs.appendFileSync(file('src/a.ts'), '// generated\n');
    const seen = watch.closeWatch('toolu_1', B);
    assert.deepEqual(seen.rels, ['src/a.ts']);
    assert.deepEqual(
      seen.touched.map(({ rel, owners, first }) => [rel, owners, first]),
      [['src/a.ts', [A], true]],
    );
    assert.equal(fs.readFileSync(seen.touched[0].copy, 'utf8'), before);
    assert.equal(fs.readFileSync(baselineFile(B, 'src/a.ts'), 'utf8'), before);
    seen.done();
    assert.equal(fs.existsSync(seen.touched[0].copy), false);
    // The second time the file is this session's as well.
    recordChanges(B, ['src/a.ts']);
    open('toolu_2');
    fs.appendFileSync(file('src/a.ts'), '// again\n');
    assert.equal(close('toolu_2').touched[0].first, false);
    assert.equal(fs.readFileSync(baselineFile(B, 'src/a.ts'), 'utf8'), before);
  });

  test('what another session recorded in between, or was let through for, is its own', () => {
    const owner = (pid, sessionId) => ({ pid, born: null, statusFile: null, sessionId });
    const a = owner(process.pid, A);
    queue.enter(a, { mode: 'auto', lanes: 2 });
    open();
    change(A, 'src/a.ts');
    fs.appendFileSync(file('src/c.ts'), '// not recorded yet\n');
    const mine = queue.readQueue()[0];
    const turn = { id: 'p1', files: ['src/c.ts'], times: { 'src/c.ts': Date.now() } };
    queue.inGate(() => queue.rewrite(mine, { ...mine.data, turn }));
    fs.appendFileSync(file('src/b.ts'), '// generated\n');
    assert.deepEqual(close().rels, ['src/b.ts']);
  });

  test('the files are added to the open turn of the session', () => {
    const b = { pid: process.pid, born: null, statusFile: null, sessionId: B };
    const { mine } = queue.enter(b, { mode: 'auto', lanes: 2, turn: { id: 'p1', agent: false } });
    open('toolu_1', { seq: mine.seq });
    fs.appendFileSync(file('src/a.ts'), '// generated\n');
    assert.deepEqual(close().rels, ['src/a.ts']);
    assert.deepEqual(queue.readQueue()[0].data.turn.files, ['src/a.ts']);
  });

  test('the mark of a command that ran alone ends it, and nothing is compared', () => {
    const b = { pid: process.pid, born: null, statusFile: null, sessionId: B };
    const { mine } = queue.enter(b, { mode: 'auto', lanes: 2 });
    queue.inGate(() => queue.rewrite(mine, { ...mine.data, wide: { at: Date.now() } }));
    assert.equal(open('toolu_w', { seq: mine.seq, wide: true }), true);
    fs.appendFileSync(file('src/a.ts'), '// pulled\n');
    assert.deepEqual(close('toolu_w'), { rels: [], touched: [] });
    assert.equal(queue.readQueue()[0].data.wide, undefined);
  });

  test('a watch of another session, a broken one and none at all give nothing', () => {
    open();
    fs.appendFileSync(file('src/a.ts'), '// generated\n');
    assert.deepEqual(close('toolu_1', A), { rels: [], touched: [] });
    assert.equal(fs.existsSync(watch.watchFile('toolu_1')), false);
    fs.mkdirSync(watch.WATCH_DIR, { recursive: true });
    fs.writeFileSync(watch.watchFile('toolu_bad'), '{ not json');
    assert.deepEqual(close('toolu_bad'), { rels: [], touched: [] });
    assert.deepEqual(close('toolu_none'), { rels: [], touched: [] });
    assert.deepEqual(close('../x'), { rels: [], touched: [] });
  });
});

describe('commands of two sessions that run at the same time', () => {
  const owner = (pid, sessionId, statusFile) => ({ pid, born: null, statusFile, sessionId });
  // Both sessions are at work: a command counts as running while the turn of its session is open.
  const tickets = (statusFile = null) => {
    const entry = { mode: 'auto', lanes: 2, turn: { id: 'p1', agent: false } };
    const a = queue.enter(owner(process.pid, A, statusFile), entry);
    const b = queue.enter(owner(process.ppid, B, null), entry);
    return { a: a.mine.seq, b: b.mine.seq };
  };
  const begin = (id, sessionId, seq, line) => watch.openWatch(id, { sessionId, seq, line });
  // As if the commands of these calls had started that long ago.
  const age = (ms, ...ids) => {
    for (const id of ids) {
      const noted = JSON.parse(fs.readFileSync(watch.watchFile(id), 'utf8'));
      fs.writeFileSync(watch.watchFile(id), JSON.stringify({ ...noted, at: noted.at - ms }));
    }
  };
  // The end of a command as the session guard handles it: what the watch saw is recorded.
  const end = (id, sessionId) => {
    const seen = watch.closeWatch(id, sessionId);
    const joint = seen.files.filter((entry) => entry.joint).map(({ rel, joint }) => [rel, joint]);
    recordChanges(sessionId, seen.rels);
    seen.done();
    return { rels: [...seen.rels].sort(), joint: Object.fromEntries(joint) };
  };
  const NONE = { rels: [], joint: {} };

  test('a file that only one of the two lines names is of that session', () => {
    const { a, b } = tickets();
    begin('toolu_a', A, a, 'python3 tools/gen.py ./src/a.ts');
    begin('toolu_b', B, b, 'node scripts/fix.mjs');
    age(60_000, 'toolu_a', 'toolu_b');
    fs.appendFileSync(file('src/a.ts'), '// generated\n');
    // The command that ends first leaves the file to the one whose line names it.
    assert.deepEqual(end('toolu_b', B), NONE);
    assert.deepEqual(end('toolu_a', A), { rels: ['src/a.ts'], joint: {} });
    // The command that names it keeps it for itself when it ends first.
    begin('toolu_a2', A, a, 'python3 tools/gen.py c.ts');
    begin('toolu_b2', B, b, 'node scripts/fix.mjs');
    age(60_000, 'toolu_a2', 'toolu_b2');
    fs.appendFileSync(file('src/c.ts'), '// generated\n');
    assert.deepEqual(end('toolu_a2', A), { rels: ['src/c.ts'], joint: {} });
    assert.deepEqual(end('toolu_b2', B), NONE);
    assert.deepEqual([readManifest(A).sort(), readManifest(B)], [['src/a.ts', 'src/c.ts'], []]);
  });

  test('a short command beside a long one takes what changed while it ran', () => {
    const { a, b } = tickets();
    begin('toolu_a', A, a, 'npm test');
    age(10 * 60_000, 'toolu_a');
    begin('toolu_b', B, b, 'python3 tools/gen.py');
    fs.appendFileSync(file('src/b.ts'), '// generated\n');
    assert.deepEqual(end('toolu_b', B), { rels: ['src/b.ts'], joint: {} });
    assert.deepEqual(end('toolu_a', A), NONE);
  });

  test('two commands of about the same length share a file that neither line names', () => {
    const { a, b } = tickets();
    begin('toolu_a', A, a, 'npm run codemod');
    begin('toolu_b', B, b, 'python3 tools/gen.py');
    age(60_000, 'toolu_a', 'toolu_b');
    fs.appendFileSync(file('src/c.ts'), '// generated\n');
    const first = { 'src/c.ts': { with: [A], first: true } };
    assert.deepEqual(end('toolu_b', B), { rels: ['src/c.ts'], joint: first });
    const second = { 'src/c.ts': { with: [B], first: false } };
    assert.deepEqual(end('toolu_a', A), { rels: ['src/c.ts'], joint: second });
    assert.deepEqual([readManifest(A), readManifest(B)], [['src/c.ts'], ['src/c.ts']]);
    const held = queue.readQueue().map((ticket) => ticket.data.turn.files);
    assert.deepEqual(held, [['src/c.ts'], ['src/c.ts']]);
    // Nothing of the exchange between the two is left behind.
    assert.deepEqual(fs.readdirSync(watch.WATCH_DIR), []);
  });

  test('a command of a session that waits for the user, or has no place, does not count', () => {
    const status = path.join(base, 'status-a.json');
    const say = (state) =>
      fs.writeFileSync(status, JSON.stringify({ pid: process.pid, status: state }));
    say('waiting');
    const { a, b } = tickets(status);
    begin('toolu_a', A, a, 'npm run codemod');
    begin('toolu_none', A, null, 'npm run codemod');
    begin('toolu_b', B, b, 'python3 tools/gen.py');
    age(60_000, 'toolu_a', 'toolu_none', 'toolu_b');
    fs.appendFileSync(file('src/c.ts'), '// generated\n');
    assert.deepEqual(end('toolu_b', B), { rels: ['src/c.ts'], joint: {} });
    // The user has answered: the command of the other session runs from here on.
    say('busy');
    begin('toolu_b2', B, b, 'python3 tools/gen.py');
    age(60_000, 'toolu_b2');
    fs.appendFileSync(file('src/b.ts'), '// generated\n');
    assert.deepEqual(Object.keys(end('toolu_b2', B).joint), ['src/b.ts']);
  });

  test('a watch that a call left behind is taken away, not one of another thread or session', () => {
    open('toolu_1');
    open('toolu_2', { agent: 'agent-1' });
    watch.openWatch('toolu_3', { sessionId: A });
    open('toolu_4');
    fs.mkdirSync(path.join(watch.WATCH_DIR, 'toolu_1'));
    fs.writeFileSync(path.join(watch.WATCH_DIR, 'toolu_1.joint'), '');
    assert.equal(watch.dropWatches(B, { keep: 'toolu_4' }), 1);
    const left = ['toolu_2.json', 'toolu_3.json', 'toolu_4.json'];
    assert.deepEqual(fs.readdirSync(watch.WATCH_DIR).sort(), left);
    assert.equal(watch.dropWatches(B, { agent: 'agent-1' }), 1);
    assert.equal(watch.dropWatches(B), 1);
    assert.deepEqual(fs.readdirSync(watch.WATCH_DIR), ['toolu_3.json']);
  });

  test('the mark of a command that ran on the yes of the user says so at its end', () => {
    open('toolu_w', { wide: true, asked: true });
    assert.deepEqual(watch.closeWatch('toolu_w', B).wide, { asked: true });
    open('toolu_w2', { wide: true });
    assert.deepEqual(watch.closeWatch('toolu_w2', B).wide, { asked: false });
    open('toolu_3');
    assert.equal(watch.closeWatch('toolu_3', B).wide, undefined);
  });

  test('the words of a line that may name a file are kept, options and short words are not', () => {
    const line = "cd src && python3 ./tools/gen.py --out 'src/a.ts' -v > log.txt";
    const kept = ['src', 'python3', 'tools/gen.py', 'src/a.ts', 'log.txt'];
    assert.deepEqual(watch.namesOf(line), kept);
  });
});
