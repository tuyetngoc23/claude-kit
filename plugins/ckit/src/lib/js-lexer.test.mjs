// Run: node --test src/lib/js-lexer.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { tokenize } from './js-lexer.mjs';

const commentsIn = (text, fileName) => {
  const { comments, clean } = tokenize(text, { fileName });
  return { clean, found: comments.map((comment) => text.slice(comment.pos, comment.end)) };
};

describe('tokenize', () => {
  test('finds every comment and nothing that only looks like one', () => {
    const text = [
      '#!/usr/bin/env node',
      "const url = 'http://example.com'; // after a string",
      'const re = /\\/\\/[{\'"]/g; /* after a regex */',
      'const t = `a ${b /* in a template */} // text ${`nested ${c}`}`;',
      'const half = total / 2 / 3; // after a division',
      'export function App() {',
      '  return (',
      '    <p title="a // b">',
      "      Don't stop: http://example.com {/* in JSX */}",
      '    </p>',
      '  );',
      '}',
    ].join('\n');
    assert.deepEqual(commentsIn(text, 'src/App.jsx'), {
      clean: true,
      found: [
        '// after a string',
        '/* after a regex */',
        '/* in a template */',
        '// after a division',
        '/* in JSX */',
      ],
    });
  });

  test('a byte order mark and CRLF line ends keep lines and columns right', () => {
    const text = `${String.fromCharCode(0xfeff)}export const a = 1;\r\n\r\nexport const b = 2;\r\n`;
    const { tokens, clean } = tokenize(text, { fileName: 'src/a.ts' });
    const placed = tokens
      .filter((token) => token.text === 'export')
      .map(({ line, col, first }) => [line, col, first]);
    assert.equal(clean, true);
    assert.deepEqual(placed, [
      [1, 0, true],
      [3, 0, true],
    ]);
  });

  test('in .tsx a generic arrow function is not a JSX element', () => {
    const text = 'const id = <T,>(value: T) => value;\nconst el = <div>a</div>;\n';
    const { tokens, clean } = tokenize(text, { fileName: 'src/a.tsx' });
    assert.equal(clean, true);
    assert.deepEqual(
      tokens.filter((token) => token.tag).map((token) => `${token.tag} ${token.text}`),
      ['open div', 'close div'],
    );
  });

  test('an unterminated string marks the text as guessed', () => {
    const { clean } = tokenize("const a = 'oops\nconst b = 1;\n", { fileName: 'src/a.js' });
    assert.equal(clean, false);
  });
});
