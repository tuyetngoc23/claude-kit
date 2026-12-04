// Run: node --test src/reuse/scan.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadTypescript } from '../lib/typescript.mjs';
import { scanSymbols } from './scan.mjs';
import { extractSymbols, readerFor } from './symbols.mjs';

const ANGULAR = [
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

const JAVASCRIPT = [
  "import express from 'express'",
  '',
  '/** Sends the invite. */',
  'export async function sendInvite({ email, link }) {',
  '  const subject = `Invite for ${email}`',
  '  return mailer.send({ to: email, subject, html: `<a href="${link}">${link}</a>` })',
  '}',
  '',
  'export const Banner = ({ title }) => (',
  '  <p className="banner">Don\'t miss {title} // not a comment</p>',
  ')',
  '',
  "const LIMITS = { daily: 10, 'per-hour': 2 }",
  'module.exports = { LIMITS }',
].join('\n');

const TYPESCRIPT = [
  'export interface User { id: string; readonly name?: string; greet(): void }',
  "export type Role = 'admin' | 'staff'",
  'export const enum Mode { Light, Dark }',
  'export function first<T>(items: T[]): T',
  'export function first(items: any) {',
  '  return items[0]',
  '}',
  'export const cache = new Map<string, number>()',
  'export const pick = <T,>(value: T): T => value',
].join('\n');

describe('scanSymbols', () => {
  const touched = (lines) =>
    scanSymbols(ANGULAR, { changed: new Set(lines) })
      .filter((found) => found.touched)
      .map((found) => found.key);

  test('a JSDoc-only edit touches nothing', () => assert.deepEqual(touched([1]), []));
  test('reports only the changed declaration', () => assert.deepEqual(touched([2]), ['a']));
  test('a member edit reports the member, not the class', () =>
    assert.deepEqual(touched([8]), ['XComponent.save']));
  test('an API change reports the class', () => assert.deepEqual(touched([6]), ['XComponent']));

  test('describes classes and skips lifecycle hooks', () => {
    const all = scanSymbols(ANGULAR);
    assert.deepEqual(
      all.map((found) => found.key),
      ['a', 'b', 'XComponent', 'XComponent.save', 'XComponent.log'],
    );
    const component = all.find((found) => found.key === 'XComponent');
    assert.equal(component.signature, '@component app-x XComponent { in: size }');
    assert.equal(all.find((found) => found.key === 'XComponent.log').visibility, 'private');
    assert.equal(all.find((found) => found.key === 'b').exported, false);
  });

  test('a renamed copy has the same normalized code', () => {
    const [left] = scanSymbols(
      "function typeNames(types: string[]): string { return types.map((type) => type.split('/')[1]).join(', '); }",
    );
    const [right] = scanSymbols(
      "function mimeLabels(list: string[]): string { return list.map((item) => item.split('/')[1]).join(', '); }",
    );
    assert.equal(left.norm, right.norm);
  });

  test('reads JavaScript without semicolons, with JSX, next to CommonJS', () => {
    const found = scanSymbols(JAVASCRIPT, { fileName: 'src/invite.jsx' });
    assert.deepEqual(
      found.map((symbol) => [
        symbol.key,
        symbol.kind,
        symbol.line,
        symbol.endLine,
        symbol.exported,
      ]),
      [
        ['sendInvite', 'function', 4, 7, true],
        ['Banner', 'function', 9, 11, true],
        ['LIMITS', 'const', 13, 13, false],
      ],
    );
    assert.equal(found[0].doc, 'Sends the invite.');
    assert.equal(found[0].signature, 'sendInvite({ email, link })');
    assert.deepEqual(found[2].shape, ["'per-hour'", 'daily']);
  });

  test('reads interfaces, types, enums, overloads and generics', () => {
    const found = scanSymbols(TYPESCRIPT, { fileName: 'src/a.tsx' });
    const byKey = Object.fromEntries(found.map((symbol) => [symbol.key, symbol]));
    assert.deepEqual(Object.keys(byKey), ['User', 'Role', 'Mode', 'first', 'cache', 'pick']);
    assert.deepEqual(byKey.User.shape, ['greet', 'id', 'name']);
    assert.deepEqual(byKey.Role.shape, ['admin', 'staff']);
    assert.deepEqual(byKey.Mode.shape, ['Dark', 'Light']);
    assert.deepEqual([byKey.first.line, byKey.first.paramTypes], [5, 'any']);
    assert.deepEqual(
      [byKey.cache.kind, byKey.cache.signature],
      ['const', 'cache = new Map<string, number>()'],
    );
    assert.deepEqual([byKey.pick.kind, byKey.pick.returnType], ['function', 'T']);
  });
});

// The reference must really be TypeScript: a fallback would compare the reader with itself.
const reference = loadTypescript() && readerFor('src/a.ts') === 'typescript';

describe(
  'scanSymbols next to TypeScript',
  { skip: !reference && 'no TypeScript to compare with' },
  () => {
    const FIELDS = [
      'key',
      'kind',
      'line',
      'endLine',
      'exported',
      'visibility',
      'role',
      'signature',
    ];
    const MORE = ['shape', 'paramTypes', 'returnType', 'doc', 'norm'];
    for (const [fileName, code] of [
      ['src/x.component.ts', ANGULAR],
      ['src/invite.jsx', JAVASCRIPT],
      ['src/a.tsx', TYPESCRIPT],
    ])
      test(`${fileName} is read alike`, () => {
        assert.equal(readerFor(fileName), 'typescript');
        const pick = (list) =>
          list.map((symbol) =>
            Object.fromEntries([...FIELDS, ...MORE].map((field) => [field, symbol[field]])),
          );
        assert.deepEqual(
          pick(scanSymbols(code, { fileName })),
          pick(extractSymbols(code, { fileName })),
        );
      });
  },
);
