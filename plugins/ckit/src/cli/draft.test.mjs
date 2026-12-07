// Run: node --test src/cli/draft.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The fixtures must not pick up what the machine's own git config sets.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-draft-cli-')));
const root = path.join(base, 'repo');
const pad = path.join(base, 'pad');
const LINES = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
const HEAD = `${LINES.join('\n')}\n`;
const file = (rel) => path.join(root, rel);
const draft = (rel) => path.join(pad, rel);
const write = (target, content) => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};
const lines = (edits) => {
  const all = [...LINES];
  for (const [number, value] of Object.entries(edits)) all[number - 1] = value;
  return `${all.join('\n')}\n`;
};
function git(...args) {
  const run = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}
for (const rel of ['src/a.ts', 'src/b.ts']) write(file(rel), HEAD);
git('init', '-q', '-b', 'work');
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
git('add', '.');
git('commit', '-q', '-m', 'init');

// ckit reads its root and its state directory once, when its modules load.
const vars = {
  CLAUDE_KIT_ROOT: root,
  CLAUDE_KIT_STATE_DIR: path.join(base, 'state'),
  CLAUDE_KIT_CONFIG_DIR: path.join(base, 'config'),
  CLAUDE_KIT_CONFIG: '',
  CLAUDE_SESSION_ID: '',
  CLAUDE_CODE_SESSION_ID: '',
};
Object.assign(process.env, vars);
const { recordChanges } = await import('../lib/manifest.mjs');
const { QUEUE_DIR, SESSIONS_DIR } = await import('../lib/root.mjs');

const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  for (const dir of [SESSIONS_DIR, QUEUE_DIR, pad])
    fs.rmSync(dir, { recursive: true, force: true });
  git('reset', '-q', '--hard');
  git('clean', '-fdq');
});

const ckit = (args, { session = A, cwd = root } = {}) => {
  const env = { ...process.env, CLAUDE_SESSION_ID: session ?? '' };
  const run = spawnSync(process.execPath, [bin, 'draft', ...args], { cwd, env, encoding: 'utf8' });
  return { code: run.status, out: run.stdout, err: run.stderr };
};
// The other session changes a working file directly, and its guard records that.
const other = (rel, content) => {
  write(file(rel), content);
  recordChanges(B, [rel]);
};
const SETTLE =
  'Read each such draft again once and settle every marked place on top of the other change: keep what the other session did and fit your change to it, remove the marker lines, then run `ckit draft put` again. Stop and ask the user instead when the other change alters logic your work relies on, or when the result would no longer match the plan or the request.';

describe('ckit draft: from the take to the put', () => {
  test('files that nobody else changed go in as drafted', () => {
    const taken = ckit(['take', 'src/a.ts', 'src/new.ts', '--to', pad]);
    assert.deepEqual(taken, {
      code: 0,
      out: [
        'ckit draft: took 2 file(s) of session aaaaaaaa',
        `  src/a.ts -> ${draft('src/a.ts')}`,
        `  src/new.ts -> ${draft('src/new.ts')} (a new file: write it there)`,
        'Edit the drafts, not the files, then run `ckit draft put`: all of them go into the working tree at once.',
        '',
      ].join('\n'),
      err: '',
    });
    assert.equal(
      ckit(['status']).out,
      [
        'ckit draft: 2 draft(s) of session aaaaaaaa',
        `  src/a.ts -> ${draft('src/a.ts')}: not changed yet`,
        `  src/new.ts -> ${draft('src/new.ts')}: a new file, not written yet`,
        '',
      ].join('\n'),
    );
    assert.equal(
      ckit(['put']).out,
      'ckit draft: nothing to put: no draft was changed (src/a.ts, src/new.ts).\n',
    );
    write(draft('src/a.ts'), lines({ 2: 'mine' }));
    write(draft('src/new.ts'), 'export const fresh = 1;\n');
    assert.match(
      ckit(['status']).out,
      /src\/a\.ts -> \S+: changed; the file is as it was at the take\n/,
    );
    const dry = ckit(['put', '--dry-run']);
    assert.match(
      dry.out,
      /^ckit draft: would put 2 file\(s\) into the working tree at once\n {2}as drafted: src\/a\.ts, src\/new\.ts\n$/,
    );
    assert.equal(fs.readFileSync(file('src/a.ts'), 'utf8'), HEAD);
    assert.deepEqual(ckit(['put']), {
      code: 0,
      out: [
        'ckit draft: put 2 file(s) into the working tree at once',
        '  as drafted: src/a.ts, src/new.ts',
        'The drafts of these files are gone: take a file again for its next change in several steps.',
        '',
      ].join('\n'),
      err: '',
    });
    assert.equal(fs.readFileSync(file('src/a.ts'), 'utf8'), lines({ 2: 'mine' }));
    assert.equal(fs.readFileSync(file('src/new.ts'), 'utf8'), 'export const fresh = 1;\n');
    assert.equal(ckit(['status']).out, 'ckit draft: session aaaaaaaa holds no draft.\n');
    assert.equal(ckit(['put']).out, 'ckit draft: nothing to put: there is no draft.\n');
  });

  test('a file that changed in other places is merged, and Claude is told to read it', () => {
    ckit(['take', 'a.ts', 'b.ts', '--to', pad], { cwd: path.join(root, 'src') });
    write(draft('src/a.ts'), lines({ 2: 'mine' }));
    write(draft('src/b.ts'), lines({ 2: 'mine' }));
    other('src/a.ts', lines({ 7: 'theirs', 8: 'theirs', 10: 'theirs' }));
    // A change nobody recorded: the user's own, or that of a tool.
    write(file('src/b.ts'), lines({ 9: 'by hand' }));
    const result = ckit(['put']);
    assert.equal(result.code, 0);
    assert.equal(
      result.out,
      [
        'ckit draft: put 2 file(s) into the working tree at once',
        '  merged: src/a.ts changed since the take, in other places than the draft. The changes of session bbbbbbbb are kept (lines 7-8, 10 of the file now): read the file before you build on it.',
        '  merged: src/b.ts changed since the take, in other places than the draft. The changes of somebody ckit has no record of are kept (line 9 of the file now): read the file before you build on it.',
        "session-guard: src/a.ts (changed by session bbbbbbbb), src/b.ts (by no recorded session: the user, or a session that ended) already had uncommitted changes when this session first changed them. Unless a command of this session made them, they are someone else's work: keep them, and tell the user where your change overlaps theirs.",
        'The drafts of these files are gone: take a file again for its next change in several steps.',
        '',
      ].join('\n'),
    );
    assert.equal(
      fs.readFileSync(file('src/a.ts'), 'utf8'),
      lines({ 2: 'mine', 7: 'theirs', 8: 'theirs', 10: 'theirs' }),
    );
  });

  test('a file that changed in the same place: nothing is put, and the second time the user is asked', () => {
    ckit(['take', 'src/a.ts', 'src/b.ts', '--to', pad]);
    write(draft('src/a.ts'), lines({ 2: 'mine' }));
    write(draft('src/b.ts'), lines({ 2: 'mine' }));
    other('src/a.ts', lines({ 2: 'theirs' }));
    const marked = `  src/a.ts: 1 place(s), changed by session bbbbbbbb. The draft now holds the file as it is with the rest of your changes applied, and each such place marked with both versions ("<<<<<<< the file now" to ">>>>>>> your draft"). Your draft as it was: ${draft('src/a.ts')}.mine`;
    assert.deepEqual(ckit(['put']), {
      code: 1,
      out: [
        'ckit draft: nothing was put. 1 of 2 file(s) changed since the take where the draft changes them too:',
        marked,
        SETTLE,
        '',
      ].join('\n'),
      err: '',
    });
    assert.equal(fs.readFileSync(file('src/b.ts'), 'utf8'), HEAD);
    const stuck = ckit(['put']);
    assert.equal(stuck.code, 1);
    assert.match(
      stuck.err,
      /^ckit draft: the draft of src\/a\.ts still holds a place marked with both versions/,
    );
    // Settled, and changed again by the other session before the put.
    write(draft('src/a.ts'), lines({ 2: 'theirs and mine' }));
    other('src/a.ts', lines({ 2: 'theirs, once more' }));
    assert.deepEqual(ckit(['put', 'src/a.ts']), {
      code: 1,
      out: [
        'ckit draft: nothing was put. 1 of 1 file(s) changed since the take where the draft changes it too:',
        marked,
        'src/a.ts met changes of others for the second time: do not settle it on your own again. Tell the user what changed there and ask how to go on.',
        '',
      ].join('\n'),
      err: '',
    });
    assert.equal(fs.readFileSync(file('src/a.ts'), 'utf8'), lines({ 2: 'theirs, once more' }));
  });

  test('a file that was deleted meanwhile is for the user to decide', () => {
    ckit(['take', 'src/a.ts', '--to', pad]);
    write(draft('src/a.ts'), lines({ 2: 'mine' }));
    fs.rmSync(file('src/a.ts'));
    const result = ckit(['put', '--dry-run']);
    assert.equal(result.code, 1);
    assert.equal(
      result.out,
      [
        'ckit draft: nothing would be put. 1 of 1 file(s) changed since the take where the draft changes it too:',
        `  src/a.ts: the file was deleted since the take. The draft is as it was: ${draft('src/a.ts')}`,
        'A file ckit cannot merge is for the user to decide: tell them that the change made in the meantime and yours cannot both be kept automatically.',
        '',
      ].join('\n'),
    );
    assert.match(ckit(['status']).out, /src\/a\.ts -> \S+: the file was deleted since the take\n$/);
    assert.equal(
      ckit(['drop']).out,
      'ckit draft: gave up 1 draft(s): src/a.ts. The working tree was not touched.\n',
    );
  });
});

describe('ckit draft: the command line', () => {
  test('help, a word it does not know and a missing session', () => {
    const help = ckit(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.out, /^usage: ckit draft take <file>… \[--to <dir>\]\n/);
    assert.deepEqual(
      [
        ckit(['bake']).code,
        ckit(['put', '--force']).code,
        ckit(['status'], { session: null }).code,
      ],
      [2, 2, 2],
    );
    assert.match(ckit(['bake']).err, /^ckit draft: unknown action bake\nusage: /);
    assert.match(ckit(['put', '--force']).err, /^ckit draft: unknown option --force\n/);
    assert.match(ckit(['status'], { session: null }).err, /no session id/);
    assert.equal(ckit(['status', '--session', B], { session: null }).code, 0);
    const refused = ckit(['take', 'src/a.ts', '--to', 'drafts']);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /^ckit draft: drafts lies inside this checkout/);
    assert.equal(ckit([]).out, 'ckit draft: session aaaaaaaa holds no draft.\n');
  });
});
