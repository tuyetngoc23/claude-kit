// Run: node --test src/verify/i18n.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-i18n-')));
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(root, '.state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(root, '.config');
const { checkI18n, compile } = await import('./i18n.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

function file(rel, value) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(value, null, 2));
  return abs;
}

function entry(rel, base, current) {
  return {
    rel,
    abs: path.join(root, rel),
    base: base === null ? null : JSON.stringify(base, null, 2),
    current: JSON.stringify(current, null, 2),
    status: base === null ? 'added' : 'modified',
    changed: new Set([1]),
  };
}

describe('i18n', () => {
  test('compile turns a template into a matcher with lang and ns', () => {
    const template = compile('src/i18n/locales/{lang}/{ns}.json');
    assert.ok(template.regex.test('src/i18n/locales/en/common.json'));
    assert.ok(!template.regex.test('src/i18n/locales/en/common.ts'));
    assert.equal(compile('no placeholders.json'), null);
  });

  test('keys added to one language must exist in every other language of the namespace', () => {
    file('src/i18n/locales/en/common.json', { a: '1', b: '2', nested: { c: '3' } });
    file('src/i18n/locales/ko/common.json', { a: '1' });
    file('src/i18n/locales/vi/common.json', { a: '1', b: '2', nested: { c: '3' } });
    file('src/i18n/locales/vi/other.json', { z: '1' });
    const changed = entry(
      'src/i18n/locales/en/common.json',
      { a: '1' },
      { a: '1', b: '2', nested: { c: '3' } },
    );
    const result = checkI18n([changed], { files: ['src/i18n/locales/{lang}/{ns}.json'] });
    assert.deepEqual(result.languages, ['ko', 'vi']);
    assert.equal(result.issues.length, 1);
    assert.match(
      result.issues[0],
      /ko\/common\.json lacks 2 key\(s\) added to src\/i18n\/locales\/en\/common\.json: b, nested\.c/,
    );
    const limited = checkI18n([changed], {
      files: ['src/i18n/locales/{lang}/{ns}.json'],
      languages: ['en', 'vi'],
    });
    assert.deepEqual([limited.languages, limited.issues], [['vi'], []]);
  });

  test('flat templates, unchanged keys and unrelated files', () => {
    file('src/assets/i18n/en.json', { title: 'T', extra: 'E' });
    file('src/assets/i18n/vi.json', { title: 'T' });
    const files = ['src/assets/i18n/{lang}.json'];
    const added = entry('src/assets/i18n/en.json', { title: 'T' }, { title: 'T', extra: 'E' });
    assert.equal(checkI18n([added], { files }).issues.length, 1);
    const edited = entry('src/assets/i18n/en.json', { title: 'Old' }, { title: 'T', extra: 'E' });
    assert.equal(checkI18n([edited], { files }).issues.length, 1);
    const same = entry(
      'src/assets/i18n/en.json',
      { title: 'Old', extra: 'E' },
      { title: 'T', extra: 'E' },
    );
    assert.deepEqual(checkI18n([same], { files }).issues, []);
    assert.deepEqual(checkI18n([entry('src/app/a.ts', null, {})], { files }).issues, []);
    assert.deepEqual(checkI18n([added], { files: [] }).issues, []);
  });

  test('invalid JSON is reported, not thrown', () => {
    const broken = { ...entry('src/assets/i18n/en.json', { title: 'T' }, {}), current: '{ nope' };
    const result = checkI18n([broken], { files: ['src/assets/i18n/{lang}.json'] });
    assert.equal(result.issues.length, 1);
    assert.match(result.issues[0], /invalid JSON/);
  });
});
