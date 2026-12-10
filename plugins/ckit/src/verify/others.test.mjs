// Run: node --test src/verify/others.test.mjs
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

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-others-')));
const root = path.join(base, 'repo');
const abs = (rel) => path.join(root, rel);
const write = (rel, content) => {
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
  fs.writeFileSync(abs(rel), content);
};
function git(...args) {
  const run = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}
const A_TS = 'export const one = 1;\nexport const two = 2;\n';
const B_TS = "import { one, two } from './a';\nexport const sum: number = one + two;\n";
write('package.json', '{ "name": "fixture", "type": "module" }\n');
write(
  'tsconfig.json',
  JSON.stringify({
    compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler' },
  }),
);
write('src/a.ts', A_TS);
write('src/b.ts', B_TS);
write('src/c.ts', 'export const c: number = 3;\n');
write('src/gone.ts', 'export const kept = 1;\n');
write('.gitignore', 'node_modules\n');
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
// The type-check runs in this process: a test starts no memory-capped scope.
fs.mkdirSync(vars.CLAUDE_KIT_CONFIG_DIR, { recursive: true });
fs.writeFileSync(
  path.join(vars.CLAUDE_KIT_CONFIG_DIR, 'config.json'),
  JSON.stringify({ memoryGuard: { enabled: false } }),
);
const manifest = await import('../lib/manifest.mjs');
const ledger = await import('../lib/ledger.mjs');
const { QUEUE_DIR, SESSIONS_DIR } = await import('../lib/root.mjs');
const { compilerFor } = await import('../lib/typescript.mjs');
const { node } = await import('./adapters/node.mjs');
const { collectChanges } = await import('./changes.mjs');
const { crossCheck, othersWork } = await import('./others.mjs');
const typed = Boolean(compilerFor(root).found);

const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
after(() => fs.rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  for (const dir of [SESSIONS_DIR, QUEUE_DIR]) fs.rmSync(dir, { recursive: true, force: true });
  git('reset', '-q', '--hard');
  git('clean', '-fdq');
});

// What the session guard records around a change of a session.
function change(session, rel, content) {
  manifest.saveBaseline(session, rel);
  if (content === null) fs.rmSync(abs(rel));
  else write(rel, content);
  manifest.recordChanges(session, [rel]);
}
const B_MORE = `${B_TS}export const more = sum + 1;\n`;
const entriesOf = (session) => collectChanges({ sessionId: session, files: [] }).entries;
// The type-check of session A's files with those of the others along, as `ckit verify` asks.
async function check(others) {
  const entries = entriesOf(A);
  const ask = (overlay = null) =>
    node.types({ entries, dir: root, config: { typecheck: {} }, also: others.files, overlay });
  const result = await ask();
  const found = { errors: result.also, checked: result.extra, entries, others, again: ask };
  return { result, sections: await crossCheck(found) };
}

describe('othersWork', () => {
  test('a record of changes that are committed makes no session the owner of a file', async () => {
    // It sorts before B, so a list of records alone would name it.
    const OLD = '0ccccccc-0000-4000-8000-000000000003';
    manifest.recordChanges(OLD, ['src/b.ts']);
    change(B, 'src/b.ts', B_MORE);
    ledger.open('src/b.ts', B, [], manifest.baselineFile(B, 'src/b.ts'));
    // B has this one on record as well, but what it holds now is the work of A alone.
    manifest.recordChanges(B, ['src/c.ts']);
    change(A, 'src/c.ts', 'export const c: number = 4;\n');
    ledger.open('src/c.ts', A, [], manifest.baselineFile(A, 'src/c.ts'));
    const others = await othersWork(A);
    assert.deepEqual(others.files, [abs('src/b.ts')]);
    assert.deepEqual(others.of('src/b.ts'), { label: 'session bbbbbbbb', open: false });
  });

  test('names the uncommitted files of the other sessions, and whose they are', async () => {
    assert.deepEqual((await othersWork(A)).files, []);
    change(B, 'src/b.ts', B_MORE);
    change(B, 'src/new.ts', 'export const fresh = 1;\n');
    // Recorded once, but as committed now: not work in progress.
    manifest.recordChanges(B, ['src/c.ts']);
    const others = await othersWork(A);
    assert.deepEqual(others.files, [abs('src/b.ts'), abs('src/new.ts')]);
    assert.deepEqual(others.of('src/b.ts'), { label: 'session bbbbbbbb', open: false });
    assert.equal(others.of('src/a.ts'), null);
    // A session sees no files of its own, and without a session there is nobody to tell apart.
    assert.deepEqual((await othersWork(B)).files, []);
    assert.deepEqual((await othersWork(null)).files, []);
  });

  test('a file of two other sessions names both, and is open while one of them is in a turn', async () => {
    const C = 'cccccccc-0000-4000-8000-000000000003';
    change(B, 'src/b.ts', B_MORE);
    manifest.recordChanges(C, ['src/b.ts']);
    const both = { label: 'session bbbbbbbb and session cccccccc', open: false };
    assert.deepEqual((await othersWork(A)).of('src/b.ts'), both);
    // The second one is at work: this process stands in for it, with a status file.
    const queue = await import('../lib/session-queue.mjs');
    const { startTicks } = await import('../lib/scope.mjs');
    const statusFile = path.join(base, 'status-c.json');
    const status = { pid: process.pid, name: 'fix-c', status: 'busy' };
    fs.writeFileSync(statusFile, JSON.stringify({ ...status, statusUpdatedAt: Date.now() }));
    const owner = { pid: process.pid, born: startTicks(process.pid), statusFile, sessionId: C };
    queue.enter(owner, { mode: 'auto', lanes: 4 });
    assert.deepEqual((await othersWork(A)).of('src/b.ts'), {
      label: 'session bbbbbbbb and fix-c (cccccccc)',
      open: true,
    });
  });
});

describe('the cross-check of the type-check', { skip: !typed && 'no TypeScript here' }, () => {
  test('files of the other session that still type-check are counted', async () => {
    change(B, 'src/b.ts', B_MORE);
    change(A, 'src/a.ts', `${A_TS}export const three = 3;\n`);
    const { result, sections } = await check(await othersWork(A));
    assert.deepEqual([result.errors, result.also, result.extra], [[], [], 1]);
    assert.deepEqual(sections, [
      {
        status: 'ok',
        detail: '1 uncommitted file(s) of other sessions type-check with your changes',
        items: [],
      },
    ]);
  });

  test('an error there that is gone without this session’s change fails', async () => {
    change(B, 'src/b.ts', B_MORE);
    change(B, 'src/c.ts', "export const c: number = 'three';\n");
    change(A, 'src/a.ts', 'export const one = 1;\n');
    const { result, sections } = await check(await othersWork(A));
    assert.deepEqual(result.errors, []);
    assert.equal(sections.length, 2);
    assert.equal(sections[0].status, 'FAIL');
    assert.equal(
      sections[0].detail,
      '1 error(s) in files of other sessions come from your changes: they are gone when your changes are taken back. Keep what those files rely on, or tell the user what the other session has to change.',
    );
    assert.equal(sections[0].items.length, 1);
    assert.match(
      sections[0].items[0],
      /^src\/b\.ts:1:\d+ TS2305 Module '"\.\/a"' has no exported member 'two'\. {2}\(session bbbbbbbb\)$/,
    );
    // Its own mistake is not this session's to fix.
    assert.equal(sections[1].status, 'warn');
    assert.match(
      sections[1].detail,
      /^1 error\(s\) in files of other sessions that your changes do not explain/,
    );
    assert.match(sections[1].items[0], /^src\/c\.ts:1:\d+ TS2322 .* {2}\(session bbbbbbbb\)$/);
  });

  test('a file this session deleted is missed by the other one', async () => {
    change(B, 'src/b.ts', `${B_TS}export { kept } from './gone';\n`);
    change(A, 'src/gone.ts', null);
    const { result, sections } = await check(await othersWork(A));
    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      sections.map(({ status }) => status),
      ['FAIL'],
    );
    assert.match(sections[0].items[0], /^src\/b\.ts:3:\d+ TS2307 Cannot find module '\.\/gone'/);
  });

  test('while the other session is in a turn, or when the second look fails, it only warns', async () => {
    change(B, 'src/b.ts', B_MORE);
    change(A, 'src/a.ts', 'export const one = 1;\n');
    const others = await othersWork(A);
    const atWork = { ...others, of: () => ({ label: 'fix-b (bbbbbbbb)', open: true }) };
    const { sections } = await check(atWork);
    assert.deepEqual(
      sections.map(({ status }) => status),
      ['warn'],
    );
    assert.match(sections[0].items[0], / {2}\(fix-b \(bbbbbbbb\), still at work\)$/);
    const entries = entriesOf(A);
    const errors = ["src/b.ts:1:15 TS2305 Module '\"./a\"' has no exported member 'two'."];
    const failing = () => Promise.reject(new Error('no compiler'));
    const blind = await crossCheck({ errors, checked: 1, entries, others, again: failing });
    assert.deepEqual(blind, [
      {
        status: 'warn',
        detail:
          '1 error(s) in files of other sessions; whether your changes cause them could not be told',
        items: [`${errors[0]}  (session bbbbbbbb)`],
      },
    ]);
  });
});

describe('ckit verify', { skip: !typed && 'no TypeScript here' }, () => {
  const verify = (session, ...args) => {
    const env = { ...process.env, CLAUDE_SESSION_ID: session };
    const run = spawnSync(process.execPath, [bin, 'verify', ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
    return { code: run.status, out: run.stdout, err: run.stderr };
  };

  test('fails for an error this session causes in a file of another one', () => {
    change(B, 'src/b.ts', B_MORE);
    change(A, 'src/a.ts', 'export const one = 1;\n');
    const run = verify(A);
    assert.equal(run.code, 1, run.out + run.err);
    assert.match(run.out, /^\[ok\] types: TypeScript \S+ \(tsconfig\.json\); 2 root file\(s\), /m);
    assert.match(
      run.out,
      /^\[FAIL\] other sessions: 1 error\(s\) in files of other sessions come from your changes: .*\n {2}src\/b\.ts:1:\d+ TS2305 .* {2}\(session bbbbbbbb\)$/m,
    );
    // The other session is told about its own file by the plain type-check.
    assert.match(verify(B).out, /^\[FAIL\] types: .*\n {2}src\/b\.ts:1:\d+ TS2305/m);
  });

  test('says so when the files of the other session stand, and nothing when there are none', () => {
    change(A, 'src/a.ts', `${A_TS}export const three = 3;\n`);
    const alone = verify(A);
    assert.equal(alone.code, 0, alone.out + alone.err);
    assert.doesNotMatch(alone.out, /other sessions/);
    change(B, 'src/b.ts', B_MORE);
    const beside = verify(A);
    assert.equal(beside.code, 0, beside.out + beside.err);
    assert.match(
      beside.out,
      /^\[ok\] other sessions: 1 uncommitted file\(s\) of other sessions type-check with your changes$/m,
    );
    assert.doesNotMatch(verify(A, '--dry-run').out, /other sessions/);
  });
});
