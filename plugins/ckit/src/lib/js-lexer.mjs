// Splits JavaScript and TypeScript into tokens without a parser. Strings, templates, regex and JSX
// text are told apart from comments, so the readers built on it never take one for another.

const PUNCTUATORS = [
  '>>>=',
  '...',
  '===',
  '!==',
  '**=',
  '<<=',
  '>>=',
  '>>>',
  '&&=',
  '||=',
  '??=',
  '=>',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '?.',
  '++',
  '--',
  '+=',
  '-=',
  '*=',
  '%=',
  '&=',
  '|=',
  '^=',
  '**',
  '<<',
  '>>',
];
const SINGLE = new Set('{}()[];,<>+-*%&|^!~?:=.@'.split(''));
// After these words an expression starts, so `/` opens a regex and `<` a JSX element.
const BEFORE_EXPRESSION = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);
const NAME = /[A-Za-z_$ª-￿][\w$ª-￿]*/y;
const JSX_NAME = /[A-Za-z_$][\w$.:-]*/y;
const NUMBER =
  /(?:0[xXoObB][\da-fA-F_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)n?/y;
const NAME_START = /[A-Za-z_$ª-￿]/;
const DIGIT = /\d/;

const isLineBreak = (code) => code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
const isSpace = (code) =>
  code === 32 ||
  code === 9 ||
  code === 11 ||
  code === 12 ||
  code === 0xa0 ||
  code === 0xfeff ||
  (code > 0x1000 && /\s/.test(String.fromCharCode(code)));

export function jsxAllowedFor(fileName) {
  return /\.(jsx|tsx|js)$/i.test(fileName);
}

// Returns { tokens, comments, clean }. `clean` is false when the text had to be guessed at (an
// unterminated string, regex, template or JSX element), so a strict check can skip the file.
export function tokenize(text, { fileName = 'file.ts' } = {}) {
  const length = text.length;
  const jsx = jsxAllowedFor(fileName);
  const tsx = /\.tsx$/i.test(fileName);
  const tokens = [];
  const comments = [];
  let clean = true;
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (text.startsWith('#!', pos)) while (pos < length && !isLineBreak(text.charCodeAt(pos))) pos++;

  const push = (type, start, extra) => {
    const end = Math.min(pos, length);
    tokens.push({ type, text: text.slice(start, end), pos: start, end, ...extra });
  };
  const pushChar = (extra) => {
    const start = pos++;
    push('punct', start, extra);
  };

  lexExpression(false);
  placeTokens(text, tokens);
  return { tokens, comments, clean };

  function skipTrivia() {
    while (pos < length) {
      const code = text.charCodeAt(pos);
      if (code === 47 && text.charCodeAt(pos + 1) === 47) {
        const start = pos;
        while (pos < length && !isLineBreak(text.charCodeAt(pos))) pos++;
        comments.push({ pos: start, end: pos, line: true });
      } else if (code === 47 && text.charCodeAt(pos + 1) === 42) {
        const start = pos;
        const close = text.indexOf('*/', pos + 2);
        if (close < 0) clean = false;
        pos = close < 0 ? length : close + 2;
        comments.push({ pos: start, end: pos, line: false });
      } else if (isSpace(code) || isLineBreak(code)) pos++;
      else return;
    }
  }

  function lexExpression(untilBrace) {
    let depth = 0;
    for (;;) {
      skipTrivia();
      if (pos >= length) {
        if (untilBrace) clean = false;
        return;
      }
      const ch = text[pos];
      const start = pos;
      if (ch === '}') {
        if (untilBrace && depth === 0) return;
        if (depth === 0) clean = false;
        else depth--;
        pushChar();
      } else if (ch === '{') {
        depth++;
        pushChar();
      } else if (ch === '"' || ch === "'") readString(ch);
      else if (ch === '`') readTemplate();
      else if (ch === '/') {
        if (expressionCanStart()) readRegex();
        else {
          pos += text[pos + 1] === '=' ? 2 : 1;
          push('punct', start);
        }
      } else if (ch === '<' && startsJsx()) readJsxElement();
      else if (DIGIT.test(ch) || (ch === '.' && DIGIT.test(text[pos + 1] ?? ''))) {
        NUMBER.lastIndex = pos;
        pos = NUMBER.exec(text) ? NUMBER.lastIndex : pos + 1;
        push('num', start);
      } else if (ch === '#' && NAME_START.test(text[pos + 1] ?? '')) {
        pos++;
        readWord();
        push('private', start);
      } else if (NAME_START.test(ch)) {
        readWord();
        push('name', start);
      } else {
        const punct = PUNCTUATORS.find((candidate) => text.startsWith(candidate, pos));
        // `a?.5:b` is a conditional, not optional chaining.
        if (punct && !(punct === '?.' && DIGIT.test(text[pos + 2] ?? ''))) pos += punct.length;
        else {
          if (!SINGLE.has(ch) && ch !== '(' && ch !== ')' && ch !== '[' && ch !== ']')
            clean = false;
          pos++;
        }
        push('punct', start);
      }
    }
  }

  function readWord() {
    NAME.lastIndex = pos;
    pos = NAME.exec(text) ? NAME.lastIndex : pos + 1;
  }

  function expressionCanStart() {
    const prev = tokens.at(-1);
    if (!prev) return true;
    if (prev.type === 'template') return prev.text.endsWith('${');
    if (prev.type === 'name') {
      const before = tokens.at(-2)?.text;
      return before !== '.' && before !== '?.' && BEFORE_EXPRESSION.has(prev.text);
    }
    if (prev.type !== 'punct' || prev.jsxEnd) return false;
    return ![')', ']', '}', '++', '--'].includes(prev.text);
  }

  function readString(quote) {
    const start = pos++;
    while (pos < length) {
      const ch = text[pos];
      if (ch === quote) {
        pos++;
        push('str', start);
        return;
      }
      if (ch === '\\') pos += text[pos + 1] === '\r' && text[pos + 2] === '\n' ? 3 : 2;
      else if (isLineBreak(text.charCodeAt(pos))) break;
      else pos++;
    }
    clean = false;
    push('str', start);
  }

  function readTemplate() {
    let start = pos++;
    while (pos < length) {
      const ch = text[pos];
      if (ch === '\\') pos += 2;
      else if (ch === '`') {
        pos++;
        push('template', start);
        return;
      } else if (ch === '$' && text[pos + 1] === '{') {
        pos += 2;
        push('template', start);
        lexExpression(true);
        if (pos >= length) return;
        // The closing brace starts the next piece, as TypeScript's TemplateMiddle and TemplateTail do.
        start = pos++;
      } else pos++;
    }
    clean = false;
    push('template', start);
  }

  function readRegex() {
    const start = pos++;
    let inClass = false;
    while (pos < length && !isLineBreak(text.charCodeAt(pos))) {
      const ch = text[pos];
      if (ch === '\\') {
        if (isLineBreak(text.charCodeAt(pos + 1))) break;
        pos += 2;
        continue;
      }
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) {
        pos++;
        while (pos < length && /[a-z]/i.test(text[pos])) pos++;
        push('regex', start);
        return;
      }
      pos++;
    }
    clean = false;
    pos = start + 1;
    push('punct', start);
  }

  function startsJsx() {
    if (!jsx || !expressionCanStart()) return false;
    const next = text[pos + 1] ?? '';
    if (next === '>') return true;
    if (!/[A-Za-z_$]/.test(next)) return false;
    if (!tsx) return true;
    // In .tsx, `<T,>` and `<T extends U>` open the type parameters of an arrow function.
    NAME.lastIndex = pos + 1;
    NAME.exec(text);
    return !/^\s*(,|extends\b)/.test(text.slice(NAME.lastIndex, NAME.lastIndex + 12));
  }

  // `tag` marks the name of an opening or a closing tag, which TypeScript lists apart from attributes.
  function readJsxName(tag) {
    const start = pos;
    JSX_NAME.lastIndex = pos;
    pos = JSX_NAME.exec(text) ? JSX_NAME.lastIndex : pos + 1;
    push('name', start, tag ? { tag } : undefined);
  }

  function readJsxContainer() {
    pushChar({ container: true });
    lexExpression(true);
    if (pos >= length) return false;
    pushChar();
    return true;
  }

  function readJsxElement() {
    pushChar();
    skipTrivia();
    if (text[pos] === '>') {
      pushChar();
      readJsxChildren();
      return;
    }
    readJsxName('open');
    for (;;) {
      skipTrivia();
      if (pos >= length) {
        clean = false;
        return;
      }
      const ch = text[pos];
      if (ch === '/' && text[pos + 1] === '>') {
        pushChar();
        pushChar({ jsxEnd: true });
        return;
      }
      if (ch === '>') {
        pushChar();
        readJsxChildren();
        return;
      }
      if (ch === '{') {
        if (!readJsxContainer()) return;
      } else if (/[A-Za-z_$]/.test(ch)) {
        readJsxName();
        skipTrivia();
        if (text[pos] === '=') {
          pushChar();
          skipTrivia();
          if (!readJsxValue()) return;
        }
      } else {
        clean = false;
        pushChar();
      }
    }
  }

  function readJsxValue() {
    const ch = text[pos];
    if (ch === '"' || ch === "'") {
      const start = pos;
      const close = text.indexOf(ch, pos + 1);
      if (close < 0) clean = false;
      pos = close < 0 ? length : close + 1;
      push('str', start);
      return close >= 0;
    }
    if (ch === '{') return readJsxContainer();
    if (ch === '<') {
      readJsxElement();
      return true;
    }
    clean = false;
    return false;
  }

  function readJsxChildren() {
    let children = 0;
    for (;;) {
      const run = pos;
      while (pos < length && text[pos] !== '<' && text[pos] !== '{') pos++;
      // Like TypeScript's JsxText: leading whitespace left out, so a blank run is an empty token.
      let start = run;
      while (start < pos && /\s/.test(text[start])) start++;
      if (pos > run)
        tokens.push({ type: 'jsxtext', text: text.slice(start, pos), pos: start, end: pos });
      if (pos > run) children++;
      if (pos >= length) {
        clean = false;
        return;
      }
      if (text[pos] === '{' || text[pos + 1] !== '/') children++;
      if (text[pos] === '{') {
        if (!readJsxContainer()) return;
        continue;
      }
      if (text[pos + 1] !== '/') {
        readJsxElement();
        continue;
      }
      // An element without children holds an empty list, one empty token as TypeScript reads it.
      if (!children) tokens.push({ type: 'jsxtext', text: '', pos, end: pos });
      pushChar();
      pushChar();
      skipTrivia();
      if (text[pos] !== '>') readJsxName('close');
      skipTrivia();
      if (text[pos] !== '>') {
        clean = false;
        return;
      }
      pushChar({ jsxEnd: true });
      return;
    }
  }
}

// Adds line, col, endLine and `first` (no other token before it on its line) to every token.
function placeTokens(text, tokens) {
  const starts = [text.charCodeAt(0) === 0xfeff ? 1 : 0];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
    if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) starts.push(i + 1);
  }
  const lineAt = (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
  let previousEnd = 0;
  for (const token of tokens) {
    token.line = lineAt(token.pos);
    token.col = token.pos - starts[token.line - 1];
    token.endLine = lineAt(Math.max(token.pos, token.end - 1));
    token.first = previousEnd < token.line;
    if (token.end > token.pos) previousEnd = token.endLine;
  }
}
