// Run: node --test src/lib/draft.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

// The fixtures must not pick up what the machine's own git config sets.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-draft-')));
const root = path.join(base, 'repo');
const pad = path.join(base, 'pad');
const LINES = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
const HEAD = `${LINES.join('\n')}\n`;
const file = (rel) => path.join(root, rel);
const write = (target, content) => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};
const text = (target) => fs.readFileSync(target, 'utf8');
function git(...args) {
  const run = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}
for (const rel of ['src/a.ts', 'src/b.ts', 'bin/run.sh']) write(file(rel), HEAD);
write(file('src/logo.bin'), Buffer.from([1, 0, 2, 0, 3]));
fs.chmodSync(file('bin/run.sh'), 0o755);
git('init', '-q', '-b', 'work');
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
git('add', '.');
git('commit', '-q', '-m', 'init');

// ckit reads its root and its state directory once, when its modules load.
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(base, 'state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(base, 'config');
const manifest = await import('./manifest.mjs');
const ledger = await import('./ledger.mjs');
const { changedRanges } = await import('./ledger-merge.mjs');
const { sharedWith } = await import('./overlap.mjs');
const { QUEUE_DIR, SESSIONS_DIR } = await import('./root.mjs');
const { draftFiles, readDrafts } = await import('./draft-call.mjs');
const { drop, put, status, take } = await import('./draft.mjs');

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  for (const dir of [SESSIONS_DIR, QUEUE_DIR, pad])
    fs.rmSync(dir, { recursive: true, force: true });
  git('reset', '-q', '--hard');
  git('clean', '-fdq');
});

const lines = (edits, from = LINES) => {
  const all = [...from];
  for (const [number, value] of Object.entries(edits)) all[number - 1] = value;
  return `${all.join('\n')}\n`;
};
const draftOf = (rel) => path.join(pad, rel);
// The other session edits a working file directly, as the session guard would record it.
function other(rel, content) {
  const known = new Set(manifest.readManifest(B));
  manifest.saveBaseline(B, rel);
  ledger.handOverAll(B, [rel]);
  write(file(rel), content);
  manifest.recordChanges(B, [rel]);
  if (known.has(rel)) return;
  for (const { owners, dirty } of sharedWith(B, [rel]))
    if (dirty !== null) ledger.open(rel, B, dirty ? owners : [], manifest.baselineFile(B, rel));
}
const dirty = () => git('status', '--porcelain', '--untracked-files=all').trimEnd().split('\n');

describe('ckit draft: take, status and drop', () => {
  test('a take copies the file out of the tree and changes nothing in it', () => {
    const taken = take(A, ['src/a.ts', 'src/new.ts', 'src/a.ts'], { to: pad, cwd: root });
    assert.deepEqual(taken, {
      taken: [
        { rel: 'src/a.ts', draft: draftOf('src/a.ts'), fresh: false },
        { rel: 'src/new.ts', draft: draftOf('src/new.ts'), fresh: true },
      ],
    });
    assert.equal(text(draftOf('src/a.ts')), HEAD);
    assert.equal(fs.existsSync(draftOf('src/new.ts')), false);
    assert.deepEqual(draftFiles(A), ['src/a.ts', 'src/new.ts']);
    assert.deepEqual(dirty(), ['']);
    assert.deepEqual(manifest.readManifest(A), []);
    assert.deepEqual(
      status(A).map(({ rel, how, fresh }) => [rel, how, fresh]),
      [
        ['src/a.ts', 'idle', false],
        ['src/new.ts', 'idle', true],
      ],
    );
  });

  test('without --to the drafts lie in the state directory of the session', () => {
    const { taken } = take(A, ['a.ts'], { cwd: path.join(root, 'src') });
    const home = path.join(SESSIONS_DIR, A, 'draft', 'files');
    assert.deepEqual(taken, [
      { rel: 'src/a.ts', draft: path.join(home, 'src/a.ts'), fresh: false },
    ]);
  });

  test('what cannot be a draft is refused, and nothing is taken then', () => {
    const refused = (files, options) => take(A, files, { cwd: root, ...options }).refused;
    assert.equal(refused([]), 'name the files to take');
    assert.match(refused(['src/a.ts'], { to: 'drafts' }), /^drafts lies inside this checkout/);
    assert.match(refused(['src/a.ts'], { to: root }), /lies inside this checkout/);
    const link = path.join(base, 'link');
    fs.symlinkSync(root, link);
    for (const to of [link, path.join(link, 'new', 'drafts')])
      assert.match(refused(['src/a.ts'], { to }), /lies inside this checkout/);
    assert.equal(
      refused(['src/b.ts', '../x.ts'], { to: pad }),
      '../x.ts is not a file of this checkout',
    );
    assert.equal(refused(['src'], { to: pad }), 'src is not a regular file');
    assert.deepEqual(draftFiles(A), []);
    take(A, ['src/a.ts'], { to: pad, cwd: root });
    assert.equal(
      refused(['src/b.ts', 'src/a.ts'], { to: pad }),
      `src/a.ts is taken already (draft: ${draftOf('src/a.ts')}). Put it, or give it up first with \`ckit draft drop src/a.ts\`.`,
    );
    write(draftOf('src/b.ts'), 'left here by somebody\n');
    assert.equal(
      refused(['src/b.ts'], { to: pad }),
      `${draftOf('src/b.ts')} exists already: name another folder with --to`,
    );
    assert.deepEqual(draftFiles(A), ['src/a.ts']);
  });

  test('a drop gives the drafts up and leaves the tree alone', () => {
    take(A, ['src/a.ts', 'src/b.ts'], { to: pad, cwd: root });
    write(draftOf('src/a.ts'), lines({ 2: 'mine' }));
    assert.equal(
      drop(A, ['src/x.ts'], { cwd: root }).refused,
      'src/x.ts has no draft (`ckit draft status` lists them)',
    );
    assert.deepEqual(drop(A, ['src/a.ts'], { cwd: root }), { dropped: ['src/a.ts'] });
    assert.equal(fs.existsSync(draftOf('src/a.ts')), false);
    assert.deepEqual(drop(A), { dropped: ['src/b.ts'] });
    assert.deepEqual(drop(A), { dropped: [] });
    assert.deepEqual(dirty(), ['']);
    assert.deepEqual(fs.readdirSync(path.join(SESSIONS_DIR, A, 'draft', 'base')), []);
  });
});

describe('ckit draft put: the file is as it was at the take', () => {
  test('every changed draft goes into its file, and the session is recorded for it', () => {
    take(A, ['src/a.ts', 'src/b.ts', 'bin/run.sh', 'src/deep/new.ts'], { to: pad, cwd: root });
    write(draftOf('src/a.ts'), lines({ 2: 'mine' }));
    write(draftOf('bin/run.sh'), lines({ 3: 'mine' }));
    write(draftOf('src/deep/new.ts'), 'export const fresh = 1;\n');
    const result = put(A, { cwd: root });
    assert.deepEqual(result, {
      put: [
        { rel: 'src/a.ts', how: 'put', by: [], lines: null },
        { rel: 'bin/run.sh', how: 'put', by: [], lines: null },
        { rel: 'src/deep/new.ts', how: 'put', by: [], lines: null },
      ],
      same: [],
      idle: ['src/b.ts'],
      note: null,
      dryRun: false,
    });
    assert.equal(text(file('src/a.ts')), lines({ 2: 'mine' }));
    assert.equal(text(file('src/deep/new.ts')), 'export const fresh = 1;\n');
    assert.equal(fs.statSync(file('bin/run.sh')).mode & 0o777, 0o755);
    // Nothing but the three files: no temporary file is left in the tree.
    assert.deepEqual(dirty(), [' M bin/run.sh', ' M src/a.ts', '?? src/deep/new.ts']);
    assert.deepEqual(manifest.readManifest(A), ['src/a.ts', 'bin/run.sh', 'src/deep/new.ts']);
    assert.equal(text(manifest.baselineFile(A, 'src/a.ts')), HEAD);
    assert.ok(manifest.readAbsent(A).has('src/deep/new.ts'));
    // The drafts that were put are gone; the one that was not changed is still taken.
    assert.equal(fs.existsSync(draftOf('src/a.ts')), false);
    assert.deepEqual(draftFiles(A), ['src/b.ts']);
  });

  test('--dry-run reports and writes nothing', () => {
    take(A, ['src/a.ts'], { to: pad, cwd: root });
    write(draftOf('src/a.ts'), lines({ 2: 'mine' }));
    const result = put(A, { cwd: root, dryRun: true });
    assert.deepEqual(result.put, [{ rel: 'src/a.ts', how: 'put', by: [], lines: null }]);
    assert.equal(text(file('src/a.ts')), HEAD);
    assert.deepEqual(draftFiles(A), ['src/a.ts']);
    assert.deepEqual(manifest.readManifest(A), []);
  });

  test('a draft that is in the file already, or was never changed, writes nothing', () => {
    take(A, ['src/a.ts', 'src/b.ts'], { to: pad, cwd: root });
    write(draftOf('src/a.ts'), lines({ 2: 'same' }));
    write(file('src/a.ts'), lines({ 2: 'same' }));
    const before = fs.statSync(file('src/a.ts')).mtimeMs;
    assert.deepEqual(put(A, { cwd: root }), {
      put: [],
      same: ['src/a.ts'],
      idle: ['src/b.ts'],
      note: null,
      dryRun: false,
    });
    assert.equal(fs.statSync(file('src/a.ts')).mtimeMs, before);
    assert.deepEqual(draftFiles(A), ['src/b.ts']);
  });

  test('a draft that is gone, or that names no draft, stops the put', () => {
    take(A, ['src/a.ts', 'src/b.ts'], { to: pad, cwd: root });
    write(draftOf('src/b.ts'), lines({ 2: 'mine' }));
    fs.rmSync(draftOf('src/a.ts'));
    assert.equal(
      put(A, { cwd: root }).refused,
      `the draft of src/a.ts is gone (${draftOf('src/a.ts')}). Run \`ckit draft drop src/a.ts\` and take the file again; to delete a file, delete it directly.`,
    );
    assert.equal(text(file('src/b.ts')), HEAD);
    assert.match(put(A, { files: ['src/zz.ts'], cwd: root }).refused, /^src\/zz\.ts has no draft/);
    // Named alone, the other draft goes in.
    assert.deepEqual(put(A, { files: ['src/b.ts'], cwd: root }).put.length, 1);
    assert.equal(text(file('src/b.ts')), lines({ 2: 'mine' }));
  });
});

describe('ckit draft put: the file changed since the take', () => {
  test('in other places: both changes are kept, and the lines of the other one are named', () => {
    take(A, ['src/a.ts'], { to: pad, cwd: root });
    write(draftOf('src/a.ts'), lines({ 2: 'mine' }));
    other('src/a.ts', lines({ 8: 'theirs', 9: 'theirs too' }));
    const result = put(A, { cwd: root });
    assert.deepEqual(result.put, [{ rel: 'src/a.ts', how: 'merged', by: [B], lines: [[8, 9]] }]);
    assert.match(
      result.note,
      /^session-guard: src\/a\.ts \(changed by session bbbbbbbb\) already had/,
    );
    assert.equal(text(file('src/a.ts')), lines({ 2: 'mine', 8: 'theirs', 9: 'theirs too' }));
    // The ledger tells the two parts apart, so each session can commit its own.
    assert.deepEqual(
      ledger.read('src/a.ts').parts.map((part) => part.by),
      [[B], [A]],
    );
    assert.equal(String(ledger.onlyPart('src/a.ts', A).content), lines({ 2: 'mine' }));
    assert.equal(
      String(ledger.onlyPart('src/a.ts', B).content),
      lines({ 8: 'theirs', 9: 'theirs too' }),
    );
    assert.equal(
      text(manifest.baselineFile(A, 'src/a.ts')),
      lines({ 8: 'theirs', 9: 'theirs too' }),
    );
    assert.deepEqual(draftFiles(A), []);
  });

  test('a session whose changes are committed is not named for what changed since', () => {
    const C = 'cccccccc-0000-4000-8000-000000000003';
    manifest.saveBaseline(C, 'src/a.ts');
    write(file('src/a.ts'), lines({ 2: 'of c' }));
    manifest.recordChanges(C, ['src/a.ts']);
    git('commit', '-q', '-am', 'the work of c');
    try {
      take(A, ['src/a.ts'], { to: pad, cwd: root });
      // C still has the file on record, so the change of B opens a ledger, and that one tells.
      other('src/a.ts', lines({ 2: 'of c', 9: 'of b' }));
      write(draftOf('src/a.ts'), lines({ 2: 'of c', 4: 'of a' }));
      const { put: done } = put(A, { cwd: root });
      assert.deepEqual(done, [{ rel: 'src/a.ts', how: 'merged', by: [B], lines: [[9, 9]] }]);
    } finally {
      git('reset', '-q', '--hard', 'HEAD~1');
    }
  });

  test('in the same place: nothing is put, not even the other files, and the draft is rebuilt', () => {
    take(A, ['src/a.ts', 'src/b.ts'], { to: pad, cwd: root });
    write(draftOf('src/a.ts'), lines({ 2: 'mine', 6: 'mine as well' }));
    write(draftOf('src/b.ts'), lines({ 4: 'mine' }));
    const theirs = lines({ 2: 'theirs', 9: 'theirs too' });
    other('src/a.ts', theirs);
    const result = put(A, { cwd: root });
    assert.deepEqual(result, {
      conflicts: [
        {
          rel: 'src/a.ts',
          why: 'conflict',
          places: 1,
          by: [B],
          tries: 1,
          draft: draftOf('src/a.ts'),
        },
      ],
      of: 2,
      dryRun: false,
    });
    assert.equal(text(file('src/a.ts')), theirs);
    assert.equal(text(file('src/b.ts')), HEAD);
    assert.deepEqual(manifest.readManifest(A), []);
    // The draft: the file as it is, the session's other change applied, the place marked.
    const marked = [
      'line 1',
      '<<<<<<< the file now',
      'theirs',
      '=======',
      'mine',
      '>>>>>>> your draft',
      ...LINES.slice(2, 5),
      'mine as well',
      ...LINES.slice(6, 8),
      'theirs too',
      'line 10',
    ];
    assert.equal(text(draftOf('src/a.ts')), `${marked.join('\n')}\n`);
    assert.equal(text(`${draftOf('src/a.ts')}.mine`), lines({ 2: 'mine', 6: 'mine as well' }));
    assert.equal(text(draftOf('src/b.ts')), lines({ 4: 'mine' }));
    assert.deepEqual(
      status(A).map(({ rel, how, why }) => [rel, how, why]),
      [
        ['src/a.ts', 'refuse', 'marked'],
        ['src/b.ts', 'put', null],
      ],
    );
    // While a marker is left the put is refused; once the place is settled both files go in.
    assert.equal(
      put(A, { cwd: root }).refused,
      `the draft of src/a.ts still holds a place marked with both versions (${draftOf('src/a.ts')}). Settle each one and remove the marker lines, then put again.`,
    );
    const settled = lines({ 2: 'theirs and mine', 6: 'mine as well', 9: 'theirs too' });
    write(draftOf('src/a.ts'), settled);
    const again = put(A, { cwd: root });
    assert.deepEqual(
      again.put.map(({ rel, how }) => [rel, how]),
      [
        ['src/a.ts', 'put'],
        ['src/b.ts', 'put'],
      ],
    );
    assert.equal(text(file('src/a.ts')), settled);
    assert.equal(text(file('src/b.ts')), lines({ 4: 'mine' }));
    assert.equal(fs.existsSync(`${draftOf('src/a.ts')}.mine`), false);
    assert.deepEqual(fs.readdirSync(path.join(SESSIONS_DIR, A, 'draft', 'base')), []);
  });

  test('a second time for the same file is counted', () => {
    take(A, ['src/a.ts'], { to: pad, cwd: root });
    write(draftOf('src/a.ts'), lines({ 2: 'mine' }));
    other('src/a.ts', lines({ 2: 'theirs' }));
    assert.equal(put(A, { cwd: root }).conflicts[0].tries, 1);
    write(draftOf('src/a.ts'), lines({ 2: 'theirs and mine' }));
    other('src/a.ts', lines({ 2: 'theirs, changed again' }));
    const dry = put(A, { cwd: root, dryRun: true });
    assert.deepEqual([dry.conflicts[0].tries, dry.dryRun], [2, true]);
    assert.equal(text(draftOf('src/a.ts')), lines({ 2: 'theirs and mine' }));
    assert.equal(put(A, { cwd: root }).conflicts[0].tries, 2);
    assert.match(
      text(draftOf('src/a.ts')),
      /^<<<<<<< the file now\ntheirs, changed again\n=======$/m,
    );
  });

  test('a file that was deleted, or that cannot be merged, is left to the user', () => {
    take(A, ['src/a.ts', 'src/logo.bin'], { to: pad, cwd: root });
    write(draftOf('src/a.ts'), lines({ 2: 'mine' }));
    write(draftOf('src/logo.bin'), Buffer.from([1, 0, 2, 0, 9]));
    fs.rmSync(file('src/a.ts'));
    write(file('src/logo.bin'), Buffer.from([7, 0, 2, 0, 3]));
    const result = put(A, { cwd: root });
    assert.deepEqual(
      result.conflicts.map(({ rel, why, places, tries }) => [rel, why, places, tries]),
      [
        ['src/a.ts', 'deleted', 0, 1],
        ['src/logo.bin', 'binary', 0, 1],
      ],
    );
    assert.equal(text(draftOf('src/a.ts')), lines({ 2: 'mine' }));
    assert.equal(fs.existsSync(`${draftOf('src/a.ts')}.mine`), false);
    assert.equal(fs.existsSync(file('src/a.ts')), false);
  });

  test('a new file that somebody else created meanwhile is marked as a whole', () => {
    take(A, ['src/new.ts'], { to: pad, cwd: root });
    write(draftOf('src/new.ts'), 'mine\n');
    assert.equal(put(A, { cwd: root, dryRun: true }).put[0].how, 'put');
    other('src/new.ts', 'theirs\n');
    const result = put(A, { cwd: root });
    assert.deepEqual(
      result.conflicts.map(({ rel, why, by }) => [rel, why, by]),
      [['src/new.ts', 'conflict', [B]]],
    );
    assert.equal(text(file('src/new.ts')), 'theirs\n');
    assert.match(
      text(draftOf('src/new.ts')),
      /^<<<<<<< the file now\ntheirs\n=======\nmine\n>>>>>>> your draft\n$/,
    );
  });
});

describe('changedRanges', () => {
  const ranges = (from, to) => changedRanges(Buffer.from(from), Buffer.from(to));

  test('names the lines of the second text the first one does not have', () => {
    assert.deepEqual(ranges(HEAD, lines({ 2: 'x', 3: 'y', 9: 'z' })), [
      [2, 3],
      [9, 9],
    ]);
    assert.deepEqual(ranges(HEAD, `${HEAD}more\n`), [[11, 11]]);
    assert.deepEqual(ranges(HEAD, HEAD), []);
  });

  test('where lines were only removed, it names the line before them', () => {
    const fewer = `${[...LINES.slice(0, 4), ...LINES.slice(6)].join('\n')}\n`;
    assert.deepEqual(ranges(HEAD, fewer), [[4, 4]]);
    assert.deepEqual(ranges(HEAD, `${LINES.slice(1).join('\n')}\n`), [[1, 1]]);
  });
});

describe('ckit draft: the index', () => {
  test('a file nobody can read counts as no drafts', () => {
    const dir = path.join(SESSIONS_DIR, A, 'draft');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.json'), '{ not json');
    assert.deepEqual(readDrafts(A), { v: 1, n: 0, files: {} });
    assert.deepEqual(draftFiles(null), []);
    assert.deepEqual(put(A, { cwd: root }), {
      put: [],
      same: [],
      idle: [],
      note: null,
      dryRun: false,
    });
  });
});
