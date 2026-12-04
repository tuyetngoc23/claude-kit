// Run: node --test src/verify/size.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkSize, lineCount, SIZE_LIMIT } from './size.mjs';

const source = (count) =>
  `${Array.from({ length: count }, (_, index) => `export const v${index} = ${index};`).join('\n')}\n`;
const entry = (rel, before, after) => ({
  rel,
  base: before === null ? null : source(before),
  current: after === null ? null : source(after),
});

describe('lineCount', () => {
  test('counts like wc -l', () => {
    assert.equal(lineCount('a\nb\n'), 2);
    assert.equal(lineCount('a\nb'), 2);
    assert.equal(lineCount(''), 0);
  });
});

describe('checkSize', () => {
  test('fails a new file over the cap', () => {
    const { failures, preExisting } = checkSize([entry('src/app/a.ts', null, SIZE_LIMIT + 1)]);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /^src\/app\/a\.ts: 801 lines \(limit 800; new file\)/);
    assert.deepEqual(preExisting, []);
  });

  test('fails a file pushed over the cap', () => {
    const { failures } = checkSize([entry('src/app/a.ts', 790, 805)]);
    assert.match(failures[0], /805 lines \(limit 800; was 790\)/);
  });

  test('fails a file over the cap that grew', () => {
    const { failures } = checkSize([entry('src/app/a.ts', 1000, 1003)]);
    assert.match(
      failures[0],
      /1003 lines, over the limit before this session \(1000\) and 3 longer/,
    );
  });

  test('reports a file over the cap that did not grow, without failing', () => {
    const same = checkSize([
      { rel: 'src/app/a.ts', base: source(1000), current: source(1000).replace('v0', 'w0') },
    ]);
    assert.deepEqual(same.failures, []);
    assert.match(
      same.preExisting[0],
      /1000 lines \(over the limit before this session, not longer\)/,
    );
    const shorter = checkSize([entry('src/app/b.ts', 1000, 950)]);
    assert.deepEqual(shorter.failures, []);
    assert.equal(shorter.preExisting.length, 1);
  });

  test('ignores specs, tests, stories, declarations, generated and deleted files', () => {
    const result = checkSize([
      entry('src/app/a.spec.ts', null, 2000),
      entry('src/features/x/X.test.tsx', null, 2000),
      entry('src/features/x/X.stories.tsx', null, 2000),
      entry('src/typings.d.ts', null, 2000),
      entry('src/routeTree.gen.ts', null, 2000),
      entry('e2e/a.ts', null, 2000),
      entry('src/app/gone.ts', 2000, null),
      entry('src/app/exact.ts', null, SIZE_LIMIT),
    ]);
    assert.deepEqual(result, { failures: [], preExisting: [] });
  });

  test('covers React and monorepo sources by default', () => {
    const result = checkSize([
      entry('src/features/x/XPage.tsx', null, 900),
      entry('frontend/src/App.jsx', null, 900),
    ]);
    assert.equal(result.failures.length, 2);
  });

  test('takes another limit and other globs', () => {
    assert.equal(checkSize([entry('src/app/a.ts', null, 11)], 10).failures.length, 1);
    const custom = checkSize([entry('lib/a.ts', null, 11), entry('src/a.ts', null, 11)], {
      limit: 10,
      include: ['lib/**/*.ts'],
    });
    assert.equal(custom.failures.length, 1);
    assert.match(custom.failures[0], /^lib\/a\.ts/);
  });
});
