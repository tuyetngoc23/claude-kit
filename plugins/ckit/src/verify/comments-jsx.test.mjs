// Run: node --test src/verify/comments-jsx.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-comments-')));
process.env.CLAUDE_KIT_ROOT = root;
process.env.CLAUDE_KIT_STATE_DIR = path.join(root, '.state');
process.env.CLAUDE_KIT_CONFIG_DIR = path.join(root, '.config');
// The comment rule needs no TypeScript.
process.env.CLAUDE_KIT_TYPESCRIPT = 'off';
const { checkComments } = await import('./comments.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

function entry(rel, current) {
  const lines = current.split('\n').length;
  return {
    rel,
    abs: path.join(root, rel),
    base: null,
    current,
    status: 'added',
    changed: new Set(Array.from({ length: lines }, (_, i) => i + 1)),
  };
}

describe('comments in JSX', () => {
  test('text inside JSX is not a comment and a short English note passes', () => {
    const source = [
      'export function App() {',
      '  // Absolute link: the page is embedded on other origins',
      '  return (',
      '    <a href="https://example.com">',
      '      see https://example.com // not a comment, /* nor this */',
      '      {/* JSX comment, fine */}',
      '    </a>',
      '  );',
      '}',
      '',
    ].join('\n');
    const result = checkComments([entry('src/App.tsx', source)], {});
    assert.deepEqual(result, { issues: [], skipped: [] });
  });

  test('non-English, too long and commented-out code are reported with their line', () => {
    const source = [
      'export function App() {',
      '  // xin chào các bạn',
      '  const x = 1;',
      '  // one',
      '  // two',
      '  // three',
      '  const z = 2;',
      '  // const y = 2;',
      '  return <div>{x + z}</div>;',
      '}',
      '',
    ].join('\n');
    const result = checkComments([entry('src/App.jsx', source)], { maxLines: 2 });
    assert.equal(result.skipped.length, 0);
    assert.ok(result.issues.length >= 3, result.issues.join('\n'));
    assert.ok(result.issues.some((issue) => issue.startsWith('src/App.jsx:2')));
    assert.ok(result.issues.some((issue) => issue.startsWith('src/App.jsx:4')));
    assert.ok(result.issues.some((issue) => issue.startsWith('src/App.jsx:8')));
  });

  test('plain JavaScript is read without TypeScript', () => {
    const result = checkComments(
      [entry('src/util.mjs', '// Tiếng Việt\nexport const a = 1;\n')],
      {},
    );
    assert.equal(result.issues.length, 1);
    assert.deepEqual(result.skipped, []);
  });

  test('a file the lexer has to guess in is skipped, never failed', () => {
    const result = checkComments(
      [entry('src/broken.js', "const a = 'unterminated\n// Tiếng Việt\nexport const b = 1;\n")],
      {},
    );
    assert.deepEqual(result, { issues: [], skipped: ['src/broken.js'] });
  });
});
