// Run: node --test src/lib/git-branches.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  BUILT_IN_PROTECTED,
  describeProtected,
  isProtected,
  protectedBranches,
  shortBranch,
} from './git-branches.mjs';

describe('protectedBranches', () => {
  test('with nothing configured the list is the built-in one', () => {
    assert.deepEqual(protectedBranches(), BUILT_IN_PROTECTED);
  });

  test('the remote default, the integration branch and own entries are added once', () => {
    const patterns = protectedBranches({
      remoteDefaults: ['trunk', 'main'],
      integrationBranch: 'next',
      entries: ['hotfix/*', 'Trunk', 'refs/heads/qa'],
    });
    assert.deepEqual(patterns, [...BUILT_IN_PROTECTED, 'trunk', 'next', 'hotfix/*', 'qa']);
  });

  test('an entry that starts with ! takes a name off, built-in and detected ones included', () => {
    const patterns = protectedBranches({
      remoteDefaults: ['trunk'],
      entries: ['!dev', '!TRUNK', '!release/*', 'qa'],
    });
    assert.equal(patterns.includes('dev'), false);
    assert.equal(patterns.includes('trunk'), false);
    assert.equal(patterns.includes('release/*'), false);
    assert.equal(patterns.includes('qa'), true);
    assert.equal(patterns.includes('main'), true);
  });

  test('entries are read in order, so a later one wins', () => {
    assert.equal(protectedBranches({ entries: ['!dev', 'dev'] }).includes('dev'), true);
    assert.equal(protectedBranches({ entries: ['qa', '!qa'] }).includes('qa'), false);
    assert.equal(protectedBranches({ entries: [' !Main '] }).includes('main'), false);
  });

  test('entries that are not text, and a missing integration branch, are left out', () => {
    assert.deepEqual(
      protectedBranches({ integrationBranch: null, entries: [3, null, '', '  ', { a: 1 }] }),
      BUILT_IN_PROTECTED,
    );
    assert.deepEqual(protectedBranches({ entries: 'main' }), BUILT_IN_PROTECTED);
  });
});

describe('isProtected', () => {
  const patterns = protectedBranches({ entries: ['ci/*', 'build-*'] });

  test('plain names match whole, in any case, with or without refs/heads/', () => {
    assert.equal(isProtected('main', patterns), true);
    assert.equal(isProtected('MAIN', patterns), true);
    assert.equal(isProtected('refs/heads/develop', patterns), true);
    assert.equal(isProtected('maintenance', patterns), false);
    assert.equal(isProtected('feat/main', patterns), false);
    assert.equal(isProtected('developer', patterns), false);
  });

  test('a star stands for any characters, a slash included', () => {
    assert.equal(isProtected('release/1.2', patterns), true);
    assert.equal(isProtected('release/2026/q4', patterns), true);
    assert.equal(isProtected('release', patterns), false);
    assert.equal(isProtected('releases/1', patterns), false);
    assert.equal(isProtected('ci/nightly', patterns), true);
    assert.equal(isProtected('build-2026-10-15', patterns), true);
    assert.equal(isProtected('rebuild-1', patterns), false);
  });

  test('characters that mean something in a pattern language are taken literally', () => {
    assert.equal(isProtected('v1x0', protectedBranches({ entries: ['v1.0'] })), false);
    assert.equal(isProtected('v1.0', protectedBranches({ entries: ['v1.0'] })), true);
    assert.equal(isProtected('a+b', protectedBranches({ entries: ['a+b'] })), true);
  });

  test('no name is never protected', () => {
    assert.equal(isProtected('', patterns), false);
    assert.equal(isProtected(null, patterns), false);
    assert.equal(isProtected(undefined, patterns), false);
  });
});

test('shortBranch and describeProtected', () => {
  assert.equal(shortBranch('refs/heads/feat/one'), 'feat/one');
  assert.equal(shortBranch('feat/one'), 'feat/one');
  assert.equal(shortBranch('refs/tags/v1'), 'refs/tags/v1');
  assert.equal(describeProtected(['main', 'release/*']), 'main, release/*');
});
