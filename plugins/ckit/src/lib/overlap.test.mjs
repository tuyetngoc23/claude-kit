// Run: node --test src/lib/overlap.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-overlap-')));
const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
git('init', '-q', '-b', 'main');
git('config', 'user.email', 'fixture@example.com');
git('config', 'user.name', 'fixture');
for (const name of ['a', 'b', 'c', 'd']) write(`src/${name}.ts`, `export const ${name} = 1;\n`);
write('.gitignore', 'local.env\n');
git('add', '.');
git('commit', '-q', '-m', 'init');
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(root, '.ckit-state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(root, '.ckit-config');
const manifest = await import('./manifest.mjs');
const { foreignChanges, sharedWith } = await import('./overlap.mjs');
const hook = fileURLToPath(new URL('../../hooks/session-guard.mjs', import.meta.url));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const FIRST = 'aaaaaaaa-0000-4000-8000-000000000001';
const SECOND = 'bbbbbbbb-0000-4000-8000-000000000002';

// What the hook does around one edit: keep the content from before, change the file, record it.
function edit(session, rel, text) {
  manifest.saveBaseline(session, rel);
  write(rel, text);
  manifest.recordChanges(session, [rel]);
}

describe('foreignChanges', () => {
  test('a file that was clean at the first touch says nothing', () => {
    edit(FIRST, 'src/a.ts', 'export const a = 2;\n');
    assert.equal(foreignChanges(FIRST, ['src/a.ts']), null);
  });

  test('names the session whose uncommitted changes were already there', () => {
    edit(SECOND, 'src/a.ts', 'export const a = 3;\n');
    assert.equal(
      foreignChanges(SECOND, ['src/a.ts']),
      "session-guard: src/a.ts (changed by session aaaaaaaa) already had uncommitted changes when this session first changed it. Unless a command of this session made them, they are someone else's work: keep them, and tell the user where your change overlaps theirs.",
    );
  });

  test('changes that no session recorded are named as such', () => {
    write('src/b.ts', 'export const b = 5;\n');
    edit(FIRST, 'src/b.ts', 'export const b = 6;\n');
    assert.match(
      foreignChanges(FIRST, ['src/b.ts']),
      /^session-guard: src\/b\.ts \(by no recorded session: the user, or a session that ended\) already had/,
    );
  });

  test('a session that has been quiet for half a day is no longer named', () => {
    const later = Date.now() + 13 * 3_600_000;
    assert.match(
      foreignChanges(SECOND, ['src/a.ts'], later),
      /src\/a\.ts \(by no recorded session/,
    );
  });

  test('a file this session created, an ignored file and a new clean file say nothing', () => {
    manifest.saveBaseline(FIRST, 'src/new.ts');
    write('src/new.ts', 'export const fresh = 1;\n');
    manifest.recordChanges(FIRST, ['src/new.ts']);
    assert.equal(foreignChanges(FIRST, ['src/new.ts']), null);
    write('local.env', 'A=1\n');
    edit(FIRST, 'local.env', 'A=2\n');
    assert.equal(foreignChanges(FIRST, ['local.env']), null);
    assert.equal(foreignChanges(FIRST, []), null);
  });

  test('a new file somebody else left uncommitted is theirs', () => {
    write('src/theirs.ts', 'export const theirs = 1;\n');
    edit(FIRST, 'src/theirs.ts', 'export const theirs = 2;\n');
    assert.match(
      foreignChanges(FIRST, ['src/theirs.ts']),
      /src\/theirs\.ts \(by no recorded session/,
    );
  });

  test('several files make one line', () => {
    edit(SECOND, 'src/b.ts', 'export const b = 7;\n');
    const note = foreignChanges(SECOND, ['src/a.ts', 'src/b.ts', 'src/c.ts']);
    assert.match(note, /^session-guard: src\/a\.ts \(changed by session aaaaaaaa\), src\/b\.ts \(/);
    assert.match(note, /when this session first changed them\./);
    assert.equal(note.split('\n').length, 1);
  });
});

describe('sharedWith', () => {
  const THIRD = 'cccccccc-0000-4000-8000-000000000003';
  const FOURTH = 'dddddddd-0000-4000-8000-000000000004';

  test('names who recorded a file before, and whether it held changes then', () => {
    write('src/e.ts', 'export const e = 1;\n');
    write('src/f.ts', 'export const f = 1;\n');
    git('add', 'src/e.ts', 'src/f.ts');
    git('commit', '-q', '-m', 'two more');
    edit(THIRD, 'src/e.ts', 'export const e = 2;\n');
    manifest.recordChanges(THIRD, ['src/f.ts']);
    edit(FOURTH, 'src/e.ts', 'export const e = 3;\n');
    edit(FOURTH, 'src/f.ts', 'export const f = 2;\n');
    edit(FOURTH, 'src/only.ts', 'export const only = 1;\n');
    assert.deepEqual(sharedWith(FOURTH, ['src/e.ts', 'src/f.ts', 'src/only.ts']), [
      { rel: 'src/e.ts', owners: [THIRD], dirty: true },
      { rel: 'src/f.ts', owners: [THIRD], dirty: false },
    ]);
    assert.deepEqual(sharedWith(THIRD, ['src/only.ts']), [
      { rel: 'src/only.ts', owners: [FOURTH], dirty: null },
    ]);
  });

  test('a file made anew where the last commit has one was deleted by somebody else', () => {
    write('src/h.ts', 'export const h = 1;\n');
    git('add', 'src/h.ts');
    git('commit', '-q', '-m', 'one more');
    manifest.recordChanges(THIRD, ['src/h.ts', 'src/made.ts']);
    fs.rmSync(path.join(root, 'src/h.ts'));
    edit(FOURTH, 'src/h.ts', 'export const h = 9;\n');
    edit(FOURTH, 'src/made.ts', 'export const made = 1;\n');
    assert.deepEqual(sharedWith(FOURTH, ['src/h.ts', 'src/made.ts']), [
      { rel: 'src/h.ts', owners: [THIRD], dirty: true },
      { rel: 'src/made.ts', owners: [THIRD], dirty: false },
    ]);
  });
});

describe('session-guard hook', () => {
  const file = path.join(root, 'src/c.ts');
  const run = (session, event, tool = { tool_name: 'Edit', tool_input: { file_path: file } }) =>
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ hook_event_name: event, session_id: session, cwd: root, ...tool }),
      env: { ...process.env },
      encoding: 'utf8',
    }).stdout;

  test('two sessions editing one file: only the second is told, and only once', () => {
    assert.equal(run(FIRST, 'PreToolUse'), '');
    fs.writeFileSync(file, 'export const c = 2;\n');
    assert.equal(run(FIRST, 'PostToolUse'), '');

    assert.equal(run(SECOND, 'PreToolUse'), '');
    fs.writeFileSync(file, 'export const c = 3;\n');
    const told = JSON.parse(run(SECOND, 'PostToolUse')).hookSpecificOutput;
    assert.equal(told.hookEventName, 'PostToolUse');
    assert.match(
      told.additionalContext,
      /^session-guard: src\/c\.ts \(changed by session aaaaaaaa\)/,
    );

    assert.equal(run(SECOND, 'PreToolUse'), '');
    assert.equal(run(SECOND, 'PostToolUse'), '');
    assert.equal(run(FIRST, 'PostToolUse'), '');
  });

  test('a shell command that writes into such a file is told as well', () => {
    const shell = { tool_name: 'Bash', tool_input: { command: "sed -i 's/1/9/' src/d.ts" } };
    write('src/d.ts', 'export const d = 4;\n');
    assert.equal(run(FIRST, 'PreToolUse', shell), '');
    const told = JSON.parse(run(FIRST, 'PostToolUse', shell)).hookSpecificOutput;
    assert.match(told.additionalContext, /src\/d\.ts \(by no recorded session/);
    assert.equal(run(FIRST, 'PostToolUse', shell), '');
  });
});
