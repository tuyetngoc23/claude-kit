// Run: node --test test/release.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, nextVersion, rollChangelog, setVersion } from '../../../scripts/release.mjs';
import { pluginVersion } from '../src/lib/version.mjs';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const script = path.join(repo, 'scripts', 'release.mjs');
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-release-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

// How many version fields a release has to change in each file.
const FIELDS = {
  'plugins/ckit/.claude-plugin/plugin.json': 1,
  'plugins/ckit/package.json': 1,
  '.claude-plugin/marketplace.json': 1,
};
const CHANGELOG = 'plugins/ckit/CHANGELOG.md';
const OLDER = '## [0.0.1] - 2026-01-01\n\n- First.\n';
const NOTES = `# Changelog\n\n## [Unreleased]\n\n### Added\n\n- A thing.\n\n${OLDER}`;

// The real version files of this repository next to a changelog the test controls.
function copyOfRepo(name, changelog) {
  const dir = path.join(base, name);
  for (const file of Object.keys(FIELDS)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(repo, file), path.join(dir, file));
  }
  fs.writeFileSync(path.join(dir, CHANGELOG), changelog);
  return dir;
}

function release(dir, ...argv) {
  const out = [];
  const code = main(argv, {
    repo: dir,
    say: (text) => out.push(text),
    warn: (text) => out.push(text),
  });
  return { code, out: out.join('') };
}

describe('release', () => {
  test('nextVersion steps one part and resets the lower ones', () => {
    assert.equal(nextVersion('1.2.3', 'patch'), '1.2.4');
    assert.equal(nextVersion('1.2.3', 'minor'), '1.3.0');
    assert.equal(nextVersion('1.2.3', 'major'), '2.0.0');
    assert.equal(nextVersion('1.9.0', '1.10.0'), '1.10.0');
  });

  test('nextVersion refuses what is not above the current version', () => {
    assert.throws(() => nextVersion('1.2.3', '1.2.3'), /1\.2\.3 is not above the current 1\.2\.3/);
    assert.throws(() => nextVersion('1.10.0', '1.9.9'), /not above/);
    for (const bump of ['next', '1.2', '01.2.3', '1.2.3-beta', 'constructor', ''])
      assert.throws(() => nextVersion('1.2.3', bump), /is not patch, minor, major or a version/);
    assert.throws(() => nextVersion('latest', 'patch'), /is not x\.y\.z/);
  });

  test('setVersion changes the first fields only and nothing else in the text', () => {
    const lock = [
      '{',
      '  "version": "0.1.0",',
      '  "packages": {',
      '    "": { "version": "0.1.0" },',
      '    "node_modules/x": { "version": "0.1.0" }',
      '  }',
      '}',
      '',
    ].join('\n');
    const bumped = setVersion(lock, '0.1.0', '0.2.0', 2);
    assert.deepEqual(JSON.parse(bumped), {
      version: '0.2.0',
      packages: { '': { version: '0.2.0' }, 'node_modules/x': { version: '0.1.0' } },
    });
    assert.equal(bumped.replaceAll('0.2.0', '0.1.0'), lock);
    assert.throws(
      () => setVersion('{ "version": "0.3.0" }', '0.1.0', '0.2.0'),
      /expected 1 × .*found 0/,
    );
    assert.throws(() => setVersion(lock, '0.1.0', '0.2.0', 4), /expected 4 × .*found 3/);
  });

  test('rollChangelog dates what was unreleased and leaves an empty section behind', () => {
    const dated = '## [0.1.0] - 2026-02-03\n\n### Added\n\n- A thing.\n';
    assert.equal(
      rollChangelog(NOTES, '0.1.0', '2026-02-03'),
      `# Changelog\n\n## [Unreleased]\n\n${dated}\n${OLDER}`,
    );
    assert.equal(
      rollChangelog('## [Unreleased]\n\n- Only this.\n', '1.0.0', '2026-02-03'),
      '## [Unreleased]\n\n## [1.0.0] - 2026-02-03\n\n- Only this.\n',
    );
  });

  test('rollChangelog refuses an empty or missing section and a version it already has', () => {
    const empty = `# Changelog\n\n## [Unreleased]\n\n${OLDER}`;
    assert.throws(() => rollChangelog(empty, '0.1.0', '2026-02-03'), /nothing under/);
    assert.throws(
      () => rollChangelog('# Changelog\n', '0.1.0', '2026-02-03'),
      /no "## \[Unreleased\]"/,
    );
    assert.throws(
      () => rollChangelog(NOTES, '0.0.1', '2026-02-03'),
      /already a section for 0\.0\.1/,
    );
  });

  test('a release changes the version fields of this repository and keeps the layout', () => {
    const dir = copyOfRepo('bump', NOTES);
    const from = pluginVersion();
    const to = nextVersion(from, 'minor');
    const run = release(dir, 'minor');
    assert.equal(run.code, 0, run.out);
    assert.match(run.out, new RegExp(`^ckit ${from} → ${to}\\n`));
    for (const [file, count] of Object.entries(FIELDS)) {
      const before = fs.readFileSync(path.join(repo, file), 'utf8').split('\n');
      const lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n');
      const changed = lines.filter((line, index) => line !== before[index]);
      assert.equal(lines.length, before.length, file);
      assert.deepEqual(
        changed.map((line) => line.trim().replace(/,$/, '')),
        Array(count).fill(`"version": "${to}"`),
        file,
      );
    }
    const notes = fs.readFileSync(path.join(dir, CHANGELOG), 'utf8');
    assert.match(
      notes,
      new RegExp(`## \\[Unreleased\\]\\n\\n## \\[${to}\\] - \\d{4}-\\d\\d-\\d\\d\\n\\n### Added`),
    );
  });

  test('a dry run and a refused release write nothing', () => {
    const dry = copyOfRepo('dry', NOTES);
    const run = release(dry, 'patch', '--dry-run');
    assert.equal(run.code, 0, run.out);
    assert.match(run.out, /dry run: nothing written/);
    assert.equal(fs.readFileSync(path.join(dry, CHANGELOG), 'utf8'), NOTES);
    const empty = '# Changelog\n\n## [Unreleased]\n';
    const refused = copyOfRepo('refused', empty);
    const stopped = release(refused, 'patch');
    assert.equal(stopped.code, 1);
    assert.match(stopped.out, /^release: plugins\/ckit\/CHANGELOG\.md: nothing under/);
    assert.equal(fs.readFileSync(path.join(refused, CHANGELOG), 'utf8'), empty);
    for (const dir of [dry, refused])
      for (const file of Object.keys(FIELDS))
        assert.equal(
          fs.readFileSync(path.join(dir, file), 'utf8'),
          fs.readFileSync(path.join(repo, file), 'utf8'),
          file,
        );
  });

  test('the script asks for a bump when it gets none, and npm run release starts it', () => {
    const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /^usage: npm run release -- <patch\|minor\|major\|x\.y\.z>/);
    const manifest = fs.readFileSync(path.join(repo, 'package.json'), 'utf8');
    const [, target] = JSON.parse(manifest).scripts.release.split(' ');
    assert.equal(path.resolve(repo, target), script);
  });
});
