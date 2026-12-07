// Run: node --test src/lib/stage.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

// The fixtures must not pick up what the machine's own git config sets.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-stage-')));
const root = path.join(base, 'repo');
const LINES = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
const HEAD = `${LINES.join('\n')}\n`;
const file = (rel) => path.join(root, rel);
const put = (rel, content) => {
  fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
  fs.writeFileSync(file(rel), content);
};
function git(...args) {
  const run = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}
for (const rel of ['src/a.ts', 'src/b.ts', 'src/shared.ts', 'src/gone.ts', 'bin/run.sh'])
  put(rel, HEAD);
put('src/crlf.ts', HEAD.replaceAll('\n', '\r\n'));
put('docs.md', 'notes\n');
fs.chmodSync(file('bin/run.sh'), 0o755);
git('init', '-q', '-b', 'work');
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
git('config', 'core.autocrlf', 'false');
git('add', '.');
git('commit', '-q', '-m', 'init');
const first = git('rev-parse', 'HEAD').trim();

// ckit reads its root and its state directory once, when its modules load.
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const manifest = await import('./manifest.mjs');
const ledger = await import('./ledger.mjs');
const { sharedWith } = await import('./overlap.mjs');
const { QUEUE_DIR, SESSIONS_DIR } = await import('./root.mjs');
const { pendingWork } = await import('./session-queue-git.mjs');
const { describe: reason, stage } = await import('./stage.mjs');

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const SHARED = 'src/shared.ts';
after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  for (const dir of [SESSIONS_DIR, QUEUE_DIR]) fs.rmSync(dir, { recursive: true, force: true });
  git('reset', '-q', '--hard', first);
  git('clean', '-fdq');
});

const lines = (edits, eol = '\n') => {
  const all = [...LINES];
  for (const [number, text] of Object.entries(edits)) all[number - 1] = text;
  return `${all.join(eol)}${eol}`;
};
// What the session guard does around one change of a session: the content from before is
// kept, the ledger hears of it, and a file a second session comes to gets its ledger.
function touch(session, rel, change) {
  const known = new Set(manifest.readManifest(session));
  manifest.saveBaseline(session, rel);
  ledger.handOverAll(session, [rel]);
  change();
  manifest.recordChanges(session, [rel]);
  if (known.has(rel)) return;
  for (const { owners, dirty } of sharedWith(session, [rel]))
    if (dirty !== null)
      ledger.open(rel, session, dirty ? owners : [], manifest.baselineFile(session, rel));
}
// Replaces whole lines of the working file.
const edit = (session, rel, edits) =>
  touch(session, rel, () => {
    const now = fs.readFileSync(file(rel), 'utf8');
    const eol = now.includes('\r\n') ? '\r\n' : '\n';
    const all = now.split(eol);
    for (const [number, text] of Object.entries(edits)) all[number - 1] = text;
    fs.writeFileSync(file(rel), all.join(eol));
  });
const index = (rel) => git('show', `:${rel}`);
const staged = () => git('diff', '--cached', '--name-status').trim().split('\n').filter(Boolean);
const unstaged = () => git('diff', '--name-only').trim().split('\n').filter(Boolean);
const commit = (message) => git('commit', '-q', '-m', message);
const rels = (entries) => entries.map((entry) => entry.rel ?? entry);
// The two sessions change lines of one file that lie apart.
const both = (rel = SHARED) => {
  edit(A, rel, { 2: 'a' });
  edit(B, rel, { 8: 'b' });
};

describe('files of one session', () => {
  test('are staged as a whole, a new and a deleted one included, and nothing else', () => {
    edit(A, 'src/a.ts', { 2: 'a' });
    touch(A, 'src/new.ts', () => put('src/new.ts', 'export const fresh = 1;\n'));
    touch(A, 'src/gone.ts', () => fs.rmSync(file('src/gone.ts')));
    edit(B, 'src/b.ts', { 2: 'b' });
    put('docs.md', 'the user wrote this\n');
    const result = stage(A);
    assert.deepEqual(rels(result.whole), ['src/a.ts', 'src/gone.ts', 'src/new.ts']);
    assert.deepEqual([result.part, result.left, result.none], [[], [], []]);
    assert.deepEqual(staged(), ['M\tsrc/a.ts', 'D\tsrc/gone.ts', 'A\tsrc/new.ts']);
    assert.deepEqual(unstaged(), ['docs.md', 'src/b.ts']);
    assert.deepEqual(ledger.stageNote().by, A);
    assert.deepEqual(Object.keys(ledger.stageNote().files).sort(), rels(result.whole));
    assert.equal(ledger.stageNote().files['src/gone.ts'], '');
  });

  test('a session without a change of its own stages nothing', () => {
    edit(B, 'src/b.ts', { 2: 'b' });
    const result = stage(A);
    assert.deepEqual([result.whole, result.part, result.left], [[], [], []]);
    assert.deepEqual(staged(), []);
    assert.equal(ledger.stageNote(), null);
  });

  test('named files and directories narrow the stage; a file of somebody else is left out', () => {
    edit(A, 'src/a.ts', { 2: 'a' });
    edit(A, 'bin/run.sh', { 2: 'a' });
    edit(B, 'src/b.ts', { 2: 'b' });
    put('docs.md', 'the user wrote this\n');
    const one = stage(A, { files: ['src/a.ts'], cwd: root });
    assert.deepEqual(rels(one.whole), ['src/a.ts']);
    assert.deepEqual(staged(), ['M\tsrc/a.ts']);
    const dir = stage(A, { files: ['.'], cwd: file('src') });
    assert.deepEqual(rels(dir.whole), ['src/a.ts']);
    assert.deepEqual(dir.left, [{ rel: 'src/b.ts', why: 'theirs', others: [B], named: false }]);
    const theirs = stage(A, { files: ['src/b.ts', 'docs.md'], cwd: root });
    assert.deepEqual(theirs.left, [
      { rel: 'docs.md', why: 'unrecorded', others: [], named: true },
      { rel: 'src/b.ts', why: 'theirs', others: [B], named: true },
    ]);
    assert.match(reason('theirs', [B]), /^session bbbbbbbb changed it, not this session$/);
    assert.match(reason('unrecorded', []), /^it is not recorded as changed by this session/);
    // The repository itself stands for all the session changed.
    assert.deepEqual(rels(stage(A, { files: ['.'], cwd: root }).whole), ['bin/run.sh', 'src/a.ts']);
    assert.match(stage(A, { files: ['../else.ts'], cwd: root }).refused, /^not a path in this/);
    assert.deepEqual(staged(), ['M\tbin/run.sh', 'M\tsrc/a.ts']);
  });
});

describe('a file two sessions changed', () => {
  test('only the part of the session goes into the index, and the file stays as it is', () => {
    both();
    const result = stage(A);
    assert.deepEqual(result.part, [{ rel: SHARED, others: [B] }]);
    assert.deepEqual([result.whole, result.left], [[], []]);
    assert.equal(index(SHARED), lines({ 2: 'a' }));
    assert.equal(fs.readFileSync(file(SHARED), 'utf8'), lines({ 2: 'a', 8: 'b' }));
    assert.equal(git('status', '--porcelain').trim(), `MM ${SHARED}`);
    // The part of the other session is what stays unstaged.
    assert.deepEqual(git('diff', '-U0', '--', SHARED).match(/^[+-](?:line \d+|[ab])$/gm), [
      '-line 8',
      '+b',
    ]);
    commit('part of a');
    assert.match(git('show', '--stat', '--format=').trim(), /^src\/shared\.ts \| 2 \+-\n 1 file/);
    // What is left is all of the other session: it goes in as a whole.
    assert.deepEqual(pendingWork(root, [SHARED], { sessions: [A] }), { state: 'clear' });
    assert.equal(pendingWork(root, [SHARED], { sessions: [B] }).kind, 'uncommitted');
    assert.deepEqual(stage(A).none, [SHARED]);
    assert.deepEqual(rels(stage(B).whole), [SHARED]);
    commit('part of b');
    assert.equal(git('status', '--porcelain'), '');
    assert.deepEqual(ledger.holders(SHARED), []);
  });

  test('the second session can go first', () => {
    both();
    assert.deepEqual(rels(stage(B).part), [SHARED]);
    assert.equal(index(SHARED), lines({ 8: 'b' }));
    commit('part of b');
    assert.deepEqual(rels(stage(A).whole), [SHARED]);
    assert.equal(index(SHARED), lines({ 2: 'a', 8: 'b' }));
  });

  test('one session, the other, the first again: both of its parts go in together', () => {
    both();
    edit(A, SHARED, { 5: 'a again' });
    assert.deepEqual(rels(stage(A).part), [SHARED]);
    assert.equal(index(SHARED), lines({ 2: 'a', 5: 'a again' }));
    // What the session changes after its stage is not in it.
    edit(A, SHARED, { 10: 'a later' });
    assert.equal(index(SHARED), lines({ 2: 'a', 5: 'a again' }));
    commit('parts of a');
    assert.deepEqual(rels(stage(B).part), [SHARED]);
    assert.equal(index(SHARED), lines({ 2: 'a', 5: 'a again', 8: 'b' }));
    commit('part of b');
    assert.deepEqual(rels(stage(A).whole), [SHARED]);
    assert.equal(index(SHARED), fs.readFileSync(file(SHARED), 'utf8'));
  });

  test('after a commit of everything the next changes are told apart again', () => {
    both();
    git('commit', '-q', '-am', 'both');
    edit(A, SHARED, { 3: 'a2' });
    edit(B, SHARED, { 9: 'b2' });
    assert.deepEqual(rels(stage(B).part), [SHARED]);
    assert.equal(index(SHARED), lines({ 2: 'a', 8: 'b', 9: 'b2' }));
  });

  test('changes that touch are left out with the reason; who came first can still stage', () => {
    edit(A, SHARED, { 2: 'a' });
    edit(B, SHARED, { 3: 'b' });
    const second = stage(B);
    assert.deepEqual(second.left, [{ rel: SHARED, why: 'conflict', others: [A], named: false }]);
    assert.match(reason('conflict', [A]), /touch lines that session aaaaaaaa changed too/);
    assert.deepEqual([second.whole, second.part, staged()], [[], [], []]);
    assert.equal(ledger.stageNote(), null);
    assert.deepEqual(rels(stage(A).part), [SHARED]);
    assert.equal(index(SHARED), lines({ 2: 'a' }));
  });

  test('line endings and the executable bit stay as they are', () => {
    both('src/crlf.ts');
    both('bin/run.sh');
    assert.deepEqual(rels(stage(A).part), ['bin/run.sh', 'src/crlf.ts']);
    assert.equal(index('src/crlf.ts'), lines({ 2: 'a' }, '\r\n'));
    assert.match(git('ls-files', '-s', '--', 'bin/run.sh'), /^100755 /);
    assert.equal(index('bin/run.sh'), lines({ 2: 'a' }));
  });

  test('a second run changes nothing', () => {
    both();
    edit(A, 'src/a.ts', { 2: 'a' });
    const one = stage(A);
    const before = [git('ls-files', '-s'), JSON.stringify(ledger.read(SHARED))];
    const note = ledger.stageNote().files;
    const two = stage(A);
    assert.deepEqual([rels(two.whole), rels(two.part)], [rels(one.whole), rels(one.part)]);
    assert.deepEqual([git('ls-files', '-s'), JSON.stringify(ledger.read(SHARED))], before);
    assert.deepEqual(ledger.stageNote().files, note);
  });

  test('--dry-run says what would happen and writes nothing', () => {
    both();
    const record = JSON.stringify(ledger.read(SHARED));
    const result = stage(A, { dryRun: true });
    assert.deepEqual([rels(result.part), result.dryRun], [[SHARED], true]);
    assert.deepEqual(staged(), []);
    assert.equal(ledger.stageNote(), null);
    assert.equal(JSON.stringify(ledger.read(SHARED)), record);
    assert.equal(fs.existsSync(path.join(QUEUE_DIR, 'stage.lock')), false);
  });

  test('without a ledger the file goes in whole, and the other session is named', () => {
    both();
    fs.rmSync(ledger.LEDGER_DIR, { recursive: true, force: true });
    assert.deepEqual(stage(A).whole, [{ rel: SHARED, also: [B] }]);
    assert.equal(index(SHARED), lines({ 2: 'a', 8: 'b' }));
  });
});

describe('what stands in the way of a stage', () => {
  test('the stage of another session that is not committed yet', () => {
    edit(A, 'src/a.ts', { 2: 'a' });
    edit(B, 'src/b.ts', { 2: 'b' });
    stage(A);
    const held = stage(B);
    assert.match(
      held.refused,
      /^session aaaaaaaa staged 1 file\(s\) with `ckit stage` and has not committed them yet \(src\/a\.ts\)\. Run `ckit stage` again after its commit\.$/,
    );
    assert.deepEqual(staged(), ['M\tsrc/a.ts']);
    commit('a');
    assert.deepEqual(rels(stage(B).whole), ['src/b.ts']);
    // The user can have both in one commit.
    edit(A, 'src/a.ts', { 3: 'a' });
    assert.deepEqual(rels(stage(A, { withStaged: true }).whole), ['src/a.ts']);
    assert.deepEqual(staged(), ['M\tsrc/a.ts', 'M\tsrc/b.ts']);
  });

  test('changes in the index that this session did not stage', () => {
    edit(A, 'src/a.ts', { 2: 'a' });
    put('docs.md', 'the user wrote this\n');
    git('add', 'docs.md', 'src/a.ts');
    assert.match(
      stage(A).refused,
      /^the index already holds changes that this session did not stage: docs\.md\. Commit or unstage them first \(`git restore --staged -- <files>`\), or pass --with-staged/,
    );
    assert.deepEqual(rels(stage(A, { withStaged: true }).whole), ['src/a.ts']);
    assert.deepEqual(staged(), ['M\tdocs.md', 'M\tsrc/a.ts']);
  });

  test('a merge that is not finished', () => {
    edit(A, 'src/a.ts', { 2: 'a' });
    fs.writeFileSync(path.join(root, '.git', 'MERGE_HEAD'), `${first}\n`);
    try {
      assert.match(stage(A).refused, /^git is in the middle of a merge: finish or abort it first$/);
      assert.match(stage(A, { dryRun: true }).refused, /middle of a merge/);
    } finally {
      fs.rmSync(path.join(root, '.git', 'MERGE_HEAD'));
    }
  });

  test('another stage that runs at this moment, but not one that left its lock behind', () => {
    edit(A, 'src/a.ts', { 2: 'a' });
    const lock = path.join(QUEUE_DIR, 'stage.lock');
    fs.mkdirSync(QUEUE_DIR, { recursive: true });
    fs.writeFileSync(lock, String(process.pid));
    assert.equal(
      stage(A).refused,
      `another \`ckit stage\` runs here (pid ${process.pid}); run it again when that one is done`,
    );
    assert.deepEqual(staged(), []);
    const ended = spawnSync(process.execPath, ['-e', '']).pid;
    fs.writeFileSync(lock, String(ended));
    assert.deepEqual(rels(stage(A).whole), ['src/a.ts']);
    assert.equal(fs.existsSync(lock), false);
  });
});
