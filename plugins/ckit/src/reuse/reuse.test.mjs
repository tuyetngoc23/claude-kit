// Run: node --test src/reuse/reuse.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { attribute, parseHunks, parseStatus } from './inventory.mjs';
import { compareSymbols, rankLike, words } from './similarity.mjs';
import { extractSymbols } from './symbols.mjs';

const UTIL = 'src/app/shared/utils/a.util.ts';
const OTHER = 'src/app/shared/utils/b.util.ts';

const symbol = (code, key, rel = UTIL) => {
  const found = extractSymbols(code).find((candidate) => candidate.key === key);
  assert.ok(found, `no symbol ${key}`);
  return { ...found, rel };
};

describe('extractSymbols', () => {
  const code = [
    '/** Doc. */',
    'export const a = (x: number): number => x + 1;',
    'const b = 2;',
    "@Component({ selector: 'app-x' })",
    'export class XComponent {',
    '  readonly size = input(0);',
    '  ngOnInit(): void {}',
    '  save(): void { this.size(); }',
    '  private log(): void {}',
    '}',
  ].join('\n');
  const touched = (lines) =>
    extractSymbols(code, { changed: new Set(lines) })
      .filter((found) => found.touched)
      .map((found) => found.key);

  test('a JSDoc-only edit touches nothing', () => assert.deepEqual(touched([1]), []));
  test('reports only the changed declaration', () => assert.deepEqual(touched([2]), ['a']));
  test('a member edit reports the member, not the class', () =>
    assert.deepEqual(touched([8]), ['XComponent.save']));
  test('an API change reports the class', () => assert.deepEqual(touched([6]), ['XComponent']));

  test('describes classes and skips lifecycle hooks', () => {
    const all = extractSymbols(code);
    assert.deepEqual(
      all.map((found) => found.key),
      ['a', 'b', 'XComponent', 'XComponent.save', 'XComponent.log'],
    );
    const component = all.find((found) => found.key === 'XComponent');
    assert.equal(component.role, 'component');
    assert.equal(component.signature, '@component app-x XComponent { in: size }');
    assert.equal(all.find((found) => found.key === 'XComponent.log').visibility, 'private');
    assert.equal(all.find((found) => found.key === 'b').exported, false);
  });

  test('a renamed copy has the same normalized code', () => {
    const left = symbol(
      "function typeNames(types: string[]): string { return types.map((type) => type.split('/')[1]).join(', '); }",
      'typeNames',
    );
    const right = symbol(
      "function mimeLabels(list: string[]): string { return list.map((item) => item.split('/')[1]).join(', '); }",
      'mimeLabels',
    );
    assert.equal(left.norm, right.norm);
  });
});

describe('git output parsing', () => {
  test('parseStatus keeps edits and new files, drops deletions and conflicts', () => {
    const z = [
      ' M src/a.ts',
      '?? src/b.ts',
      'D  src/c.ts',
      'UU src/d.ts',
      'AA src/e.ts',
      'A  src/f.ts',
      '',
    ];
    assert.deepEqual(parseStatus(z.join('\0')), [
      { rel: 'src/a.ts', added: false },
      { rel: 'src/b.ts', added: true },
      { rel: 'src/f.ts', added: true },
    ]);
  });

  test('parseHunks marks both neighbours of a deletion-only hunk', () => {
    const diff = '--- a/x.ts\n+++ b/x.ts\n@@ -10,2 +9,0 @@\n@@ -20 +19,2 @@\n';
    assert.deepEqual([...parseHunks(diff).get('x.ts')], [9, 10, 19, 20]);
  });
});

describe('similarity', () => {
  test('words splits, expands, stems and maps verbs', () => {
    assert.deepEqual(words('PAGE_IMAGE_TYPE_NAMES'), ['page', 'image', 'type', 'name']);
    assert.deepEqual(words('fetchImgLimits'), ['get', 'image', 'limit']);
  });

  const flags = [
    [
      'similar name and signature',
      'export function imageTypeLimits(field: PageImageFieldLimits): PageImageLimit[] { return []; }',
      'imageTypeLimits',
      'export function imageLimits(field: PageImageFieldLimits): PageImageLimits { return field.types; }',
      'imageLimits',
    ],
    [
      'same values',
      "export const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];",
      'ACCEPTED_IMAGE_TYPES',
      "export const PAGE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;",
      'PAGE_IMAGE_TYPES',
    ],
    [
      'same shape',
      'export interface PageUploadRule { types: string[]; maxBytes: number }',
      'PageUploadRule',
      'export interface PageImageLimit { types: readonly string[]; maxBytes: number }',
      'PageImageLimit',
    ],
    [
      'same body',
      "function typeNames(types: string[]): string { return types.map((type) => type.split('/')[1]).join(', '); }",
      'typeNames',
      "export function mimeLabels(list: string[]): string { return list.map((item) => item.split('/')[1]).join(', '); }",
      'mimeLabels',
    ],
  ];
  for (const [reason, ownCode, ownKey, otherCode, otherKey] of flags) {
    test(`flags ${ownKey} ~ ${otherKey} (${reason})`, () => {
      const match = compareSymbols(symbol(ownCode, ownKey), symbol(otherCode, otherKey, OTHER));
      assert.equal(match?.reason, reason);
    });
  }

  const quiet = [
    [
      'export function isPageEditable(page: Page): boolean { return page.draft; }',
      'isPageEditable',
      'export function isPageDeletable(page: Page): boolean { return !page.live; }',
      'isPageDeletable',
    ],
    [
      'export function widgetDefaultImageAppearance(): string | null { return null; }',
      'widgetDefaultImageAppearance',
      'export function widgetImageAppearances(): readonly string[] { return []; }',
      'widgetImageAppearances',
    ],
    [
      'export interface PageOption { id: string; name: string }',
      'PageOption',
      'export interface StoreOption { id: string; name: string }',
      'StoreOption',
    ],
    [
      'export class AComponent { pick(): void { this.open(); } }',
      'AComponent.pick',
      'export class BComponent { pick(): void { this.close(); } }',
      'BComponent.pick',
    ],
    [
      'export function imageHint(limit: Limit): string { return imageLimits(limit).join(); }',
      'imageHint',
      'export function imageLimits(limit: Limit): string[] { return []; }',
      'imageLimits',
    ],
  ];
  for (const [ownCode, ownKey, otherCode, otherKey] of quiet) {
    test(`does not flag ${ownKey} ~ ${otherKey}`, () =>
      assert.equal(
        compareSymbols(symbol(ownCode, ownKey), symbol(otherCode, otherKey, OTHER)),
        null,
      ));
  }

  test('rankLike puts the best name match first and drops weak ones', () => {
    const candidates = [
      symbol('export function imageLimits(): void {}', 'imageLimits'),
      symbol('export function imageLimitText(): string { return ""; }', 'imageLimitText'),
      symbol('export function loadPage(): void {}', 'loadPage'),
    ];
    const ranked = rankLike('image limit text', candidates).map(({ symbol: found }) => found.key);
    assert.deepEqual(ranked, ['imageLimitText', 'imageLimits']);
  });
});

describe('attribute', () => {
  const found = { key: 'f', norm: 'new code' };
  const baselines = { s1: new Map([['f', 'new code']]), s2: new Map([['f', 'old code']]) };
  const baselineIndex = (id) => baselines[id];
  const session = (id, absent = []) => ({ id, absent: new Set(absent) });

  test('a session whose baseline already held the code is not a writer', () => {
    const result = attribute(found, UTIL, {
      candidates: [session('s1'), session('s2')],
      sessionId: 's3',
      own: new Set(),
      baselineIndex,
    });
    assert.deepEqual(result, { mine: false, shared: false, by: ['s2'] });
  });

  test('a session that created the file is a writer, and own files are mine', () => {
    const result = attribute(found, UTIL, {
      candidates: [session('s1', [UTIL])],
      sessionId: 's1',
      own: new Set([UTIL]),
      baselineIndex,
    });
    assert.deepEqual(result, { mine: true, shared: false, by: [] });
  });

  test('nobody recorded means unattributed', () => {
    const result = attribute(found, UTIL, {
      candidates: [],
      sessionId: null,
      own: new Set(),
      baselineIndex,
    });
    assert.deepEqual(result, { mine: false, shared: false, by: ['unattributed'] });
  });
});
