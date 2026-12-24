// Run: node --test src/lib/leaks.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { gitFacts } from './git-facts.mjs';
import {
  COMMIT_FORMAT,
  MAX_BYTES,
  describe as listed,
  inBoth,
  scanPatch,
  scanText,
} from './leaks.mjs';

// The fixtures must not pick up what the machine's own git config sets.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

// Every sample is put together at run time: the repository's own check reads this file too.
const join = (...parts) => parts.join('');
const KEY = join('AK', 'IA', 'ABCDEFGHIJKLMNOP');
const PASSWORD = join('const password = "', 'Abc@12345', '";');
const MAIL = ['jane.doe', 'corp-mail.org'].join('@');
const SHA = 'a'.repeat(40);
const places = (result) =>
  result.findings.map((finding) => `${finding.file}:${finding.line} ${finding.kind}`);

function patchOf(file, rows, { header = [], start = 1 } = {}) {
  return [
    `diff --git a/${file} b/${file}`,
    ...header,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${start},0 +${start},${rows.length} @@`,
    ...rows,
  ].join('\n');
}

describe('a patch', () => {
  test('only added lines count, each with the line it gets in the file', () => {
    const patch = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -3,2 +3,3 @@ export function a() {',
      ` const before = "${KEY}";`,
      `-const gone = "${KEY}";`,
      `+const id = "${KEY}";`,
      '+const fine = 1;',
      '@@ -40,0 +42,1 @@',
      `+${PASSWORD}`,
      '\\ No newline at end of file',
    ].join('\n');
    assert.deepEqual(places(scanPatch(patch)), [
      'src/a.ts:4 AWS access key',
      'src/a.ts:42 assigned secret',
    ]);
  });

  test('a line that starts like a header is content inside a hunk', () => {
    const patch = patchOf('notes.md', [`++ b/${KEY}`, `--- a/${KEY}`, `+${PASSWORD}`]);
    assert.deepEqual(places(scanPatch(patch)), [
      'notes.md:1 AWS access key',
      'notes.md:2 assigned secret',
    ]);
  });

  test('a file counts by its name where the change creates or renames it', () => {
    const created = patchOf('.env.production', ['+PORT=8080'], {
      header: ['new file mode 100644'],
    });
    assert.deepEqual(places(scanPatch(created)), ['.env.production:0 env file']);
    assert.deepEqual(places(scanPatch(patchOf('.env.production', ['+PORT=8080']))), []);
    const removed = [
      'diff --git a/.env b/.env',
      'deleted file mode 100644',
      '--- a/.env',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      `-TOKEN=${KEY}`,
    ].join('\n');
    assert.deepEqual(places(scanPatch(removed)), []);
    const renamed = [
      'diff --git a/settings.txt b/.env',
      'similarity index 100%',
      'rename from settings.txt',
      'rename to .env',
    ].join('\n');
    assert.deepEqual(places(scanPatch(renamed)), ['.env:0 env file']);
    const then = `${renamed}\n${patchOf('src/a.ts', ['+const fine = 1;'])}`;
    assert.deepEqual(places(scanPatch(then)), ['.env:0 env file']);
    const binary = [
      'diff --git a/release.p12 b/release.p12',
      'new file mode 100644',
      'index 0000000..1111111',
      'Binary files /dev/null and b/release.p12 differ',
    ].join('\n');
    assert.deepEqual(places(scanPatch(binary)), ['release.p12:0 key or certificate store']);
  });

  test('personal data is reported only when asked for', () => {
    const patch = patchOf('docs/a.md', [`+ask ${MAIL}`]);
    assert.deepEqual(places(scanPatch(patch)), []);
    const found = scanPatch(patch, { personal: true });
    assert.deepEqual(places(found), ['docs/a.md:1 e-mail address']);
    assert.equal(found.findings[0].klass, 'personal');
  });

  test('each commit of a log is named with its author', () => {
    const log = [
      `\u0001${SHA}\0Jane Doe\0jane@example.com`,
      '',
      patchOf('a.ts', [`+const id = "${KEY}";`]),
      '',
      `\u0001${'b'.repeat(40)}\0Sam\0sam@example.com`,
      '',
      patchOf('a.ts', [`+const id = "${KEY}";`]),
    ].join('\n');
    const { findings } = scanPatch(log);
    assert.deepEqual(
      findings.map((finding) => finding.commit.name),
      ['Jane Doe', 'Sam'],
    );
    assert.deepEqual(listed(findings), [
      '  aaaaaaa (Jane Doe)  a.ts:1  AWS access key',
      '  bbbbbbb (Sam)  a.ts:1  AWS access key',
    ]);
  });

  test('a scan that runs out of room or of time says so', () => {
    const rows = Array.from({ length: 2000 }, (_, index) => `+const n${index} = ${index};`);
    const patch = patchOf('big.ts', [...rows, `+const id = "${KEY}";`]);
    assert.deepEqual(scanPatch(patch), {
      findings: [
        { file: 'big.ts', line: 2001, kind: 'AWS access key', klass: 'secret', commit: null },
      ],
      truncated: false,
    });
    assert.deepEqual(scanPatch(patch, { maxBytes: 1000 }), { findings: [], truncated: true });
    let now = 0;
    const late = scanPatch(patch, { until: 5, clock: () => (now += 10) });
    assert.deepEqual(late, { findings: [], truncated: true });
    assert.ok(MAX_BYTES >= 1024 * 1024);
  });
});

describe('a text and a list', () => {
  test('a text is read line by line; as a file it also counts by its name', () => {
    const text = `fix: x\n\n${PASSWORD}\n`;
    assert.deepEqual(places(scanText('the commit message', text)), [
      'the commit message:3 assigned secret',
    ]);
    assert.deepEqual(places(scanText('.env', 'PORT=1\n', { asFile: true })), ['.env:0 env file']);
  });

  test('what both sides of a merge hold is not new', () => {
    const a = scanPatch(patchOf('a.ts', [`+const id = "${KEY}";`, `+${PASSWORD}`])).findings;
    const b = scanPatch(patchOf('a.ts', ['+const fine = 1;', `+${PASSWORD}`])).findings;
    assert.deepEqual(
      inBoth(a, b).map((finding) => finding.line),
      [2],
    );
  });

  test('a long list is cut, and a file without a line number stands alone', () => {
    const many = Array.from({ length: 10 }, (_, index) => ({
      file: 'a.ts',
      line: index + 1,
      kind: 'k',
    }));
    const rows = listed([{ file: '.env', line: 0, kind: 'env file' }, ...many]);
    assert.equal(rows.length, 9);
    assert.equal(rows[0], '  .env  env file');
    assert.equal(rows.at(-1), '  and 3 more');
  });
});

describe('with git itself', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-leaks-')));
  after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  const git = (...args) => {
    const run = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
  };
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  };
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'Fixture Name');
  write('src/a.ts', 'export const a = 1;\nexport const b = 2;\n');
  write('docs/old name.md', 'plain\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');

  test('the staged patch gives the file, the line and the kind', () => {
    write('src/a.ts', `export const a = 1;\nexport const b = 2;\nconst id = "${KEY}";\n`);
    write('conf/.env', 'PORT=1\n');
    git('mv', 'docs/old name.md', 'docs/new name.md');
    git('add', '.');
    const patch = gitFacts(repo).patch(['--cached']);
    assert.equal(patch.ok, true);
    assert.deepEqual(places(scanPatch(patch.text)).sort(), [
      'conf/.env:0 env file',
      'src/a.ts:3 AWS access key',
    ]);
    assert.equal(gitFacts(repo).patch(['no-such-revision']).ok, false);
  });

  test('the commits a push would bring are read one by one', () => {
    git('commit', '-q', '-m', 'second');
    const facts = gitFacts(repo);
    const going = facts.outgoing(null, ['HEAD'], 1);
    assert.equal(going.commits.length, 1);
    assert.equal(going.more, true);
    assert.equal(going.commits[0].name, 'Fixture Name');
    assert.equal(going.commits[0].email, 'fixture@example.com');
    const patch = facts.outgoingPatch(null, ['HEAD'], 5, COMMIT_FORMAT);
    assert.equal(patch.ok, true);
    const { findings } = scanPatch(patch.text);
    const key = findings.find((finding) => finding.kind === 'AWS access key');
    assert.equal(key.file, 'src/a.ts');
    assert.equal(key.line, 3);
    assert.equal(key.commit.name, 'Fixture Name');
    assert.equal(key.commit.sha, git('rev-parse', 'HEAD'));
    assert.equal(facts.outgoing(null, ['no-such-branch'], 5), null);
  });
});
