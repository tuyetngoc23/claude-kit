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
const { baselineFile, readAbsent, recordChanges, saveBaseline, sessionDir } =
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
