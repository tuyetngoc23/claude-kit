// Run: node --test src/lib/shell-aliases.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { aliasLookup, readAliases, snapshotsDir } from './shell-aliases.mjs';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-aliases-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

function snapshots(name, files) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, lines] of Object.entries(files))
    fs.writeFileSync(path.join(dir, file), `${lines.join('\n')}\n`);
  return dir;
}

const QUOTE = "'";
const ZSH = [
  '# Snapshot file',
  'unalias -a 2>/dev/null || true',
  'gst () {',
  '\tgit status',
  '}',
  'alias -- -=' + QUOTE + 'cd -' + QUOTE,
  'alias -- ...=../..',
  'alias -- g=git',
  'alias -- gaa=' + QUOTE + 'git add --all' + QUOTE,
  'alias -- ggpush=' + QUOTE + 'git push origin "$(git_current_branch)"' + QUOTE,
  'alias -- say=' + QUOTE + 'echo it' + QUOTE + '\\' + QUOTE + QUOTE + 's done' + QUOTE,
  'alias -g G=' + QUOTE + '| grep' + QUOTE,
  'alias -s log=less',
  'alias -- odd=$' + QUOTE + 'a\\nb' + QUOTE,
  'alias -- broken=' + QUOTE + 'no end',
  'export PATH=/usr/bin',
];

describe('readAliases', () => {
  test('reads the alias lines of a zsh snapshot, quoted values included', () => {
    const aliases = readAliases(snapshots('zsh', { 'snapshot-zsh-1700000000000-abc123.sh': ZSH }));
    assert.equal(aliases.get('g'), 'git');
    assert.equal(aliases.get('gaa'), 'git add --all');
    assert.equal(aliases.get('ggpush'), 'git push origin "$(git_current_branch)"');
    assert.equal(aliases.get('say'), "echo it's done");
    assert.equal(aliases.get('...'), '../..');
    assert.equal(aliases.get('-'), 'cd -');
  });

  test('leaves out global and suffix aliases, functions and forms it cannot read', () => {
    const aliases = readAliases(snapshots('zsh', {}));
    for (const name of ['G', '-g', 'log', '-s', 'odd', 'broken', 'gst'])
      assert.equal(aliases.has(name), false, name);
  });

  test('reads the bash form too', () => {
    const dir = snapshots('bash', {
      'snapshot-bash-1700000000000-abc123.sh': [
        'alias gp=' + QUOTE + 'git push' + QUOTE,
        'alias ll=' + QUOTE + 'ls -alF' + QUOTE,
      ],
    });
    assert.equal(readAliases(dir).get('gp'), 'git push');
    assert.equal(readAliases(dir).get('ll'), 'ls -alF');
  });

  test('the newest snapshot wins, whatever its place in the listing', () => {
    const dir = snapshots('two', {
      'snapshot-zsh-1700000000002-zzz.sh': ['alias -- g=new'],
      'snapshot-zsh-1700000000001-aaa.sh': ['alias -- g=old', 'alias -- only=old'],
      'notes.txt': ['alias -- g=stray'],
    });
    assert.equal(readAliases(dir).get('g'), 'new');
    assert.equal(readAliases(dir).has('only'), false);
  });

  test('no directory, or no snapshot in it, means no aliases', () => {
    assert.equal(readAliases(path.join(base, 'missing')).size, 0);
    assert.equal(readAliases(snapshots('empty', { 'readme.md': ['x'] })).size, 0);
  });
});

test('aliasLookup reads the snapshot once, at the first question', () => {
  const dir = snapshots('lazy', { 'snapshot-zsh-1700000000000-abc123.sh': ['alias -- g=git'] });
  const lookup = aliasLookup(dir);
  fs.rmSync(dir, { recursive: true });
  assert.equal(lookup('g'), undefined);
  const again = aliasLookup(snapshots('lazy', { 'snapshot-zsh-1-x.sh': ['alias -- g=git'] }));
  assert.equal(again('g'), 'git');
  fs.rmSync(path.join(base, 'lazy'), { recursive: true });
  assert.equal(again('g'), 'git');
  assert.equal(again('other'), undefined);
});

test('snapshotsDir follows CLAUDE_CONFIG_DIR and falls back to ~/.claude', () => {
  assert.equal(
    snapshotsDir({ CLAUDE_CONFIG_DIR: '/x/cfg' }),
    path.join('/x/cfg', 'shell-snapshots'),
  );
  assert.equal(snapshotsDir({}), path.join(os.homedir(), '.claude', 'shell-snapshots'));
});
