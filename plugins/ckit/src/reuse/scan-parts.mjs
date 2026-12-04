// The building blocks of the built-in reader: brackets, statement ends, types, parameters, and
// the normalization of a declaration's tokens that the TypeScript reader applies as well.
const PAIRS = { '(': ')', '[': ']', '{': '}' };
const CLOSERS = new Set([')', ']', '}']);

// A line that starts with one of these carries on the statement above it.
const CONTINUES = new Set(
  '. ?. ? : , = => && || ?? | & + - * / % ** == === != !== < > <= >= as satisfies instanceof in extends implements'.split(
    ' ',
  ),
);

const RESERVED = new Set(
  'break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with let static yield await implements interface package private protected public'.split(
    ' ',
  ),
);

// Words TypeScript reads as keywords in types and modifiers: never a reference to another symbol.
const NOT_REFERENCES = new Set(
  'any unknown never string number boolean symbol object bigint undefined as satisfies keyof readonly declare abstract async infer is asserts override accessor unique type namespace module get set of from'.split(
    ' ',
  ),
);

const DROPPED = new Set(['export', 'default', 'declare', 'public', 'private', 'protected']);

// The partner of every bracket, the depth before each token (after it, for a closer) and the
// innermost bracket around it.
export function brackets(toks) {
  const match = new Array(toks.length).fill(-1);
  const depth = new Array(toks.length).fill(0);
  const parent = new Array(toks.length).fill(-1);
  const stack = [];
  toks.forEach((tok, k) => {
    const punct = tok.type === 'punct';
    if (punct && CLOSERS.has(tok.text) && PAIRS[toks[stack.at(-1)]?.text] === tok.text) {
      const open = stack.pop();
      match[open] = k;
      match[k] = open;
    }
    depth[k] = stack.length;
    parent[k] = stack.at(-1) ?? -1;
    if (punct && PAIRS[tok.text]) stack.push(k);
  });
  return { match, depth, parent };
}

export const at = (c, k) => c.toks[k]?.text ?? '';

export const word = (c, k) => (c.toks[k]?.type === 'name' ? c.toks[k].text : '');

export const isName = (c, k) => c.toks[k]?.type === 'name' && !RESERVED.has(c.toks[k].text);

export const isOpen = (c, k) =>
  c.toks[k]?.type === 'punct' && PAIRS[c.toks[k].text] && c.match[k] > k;

export const isClose = (c, k) => c.toks[k]?.type === 'punct' && CLOSERS.has(c.toks[k].text);

export function startsLine(c, k, level, column) {
  const tok = c.toks[k];
  return (
    tok.first &&
    c.depth[k] === level &&
    tok.col <= column &&
    !CLOSERS.has(tok.text) &&
    !CONTINUES.has(tok.text)
  );
}

// The last token of a statement or member that starts at `from`. `angles` skips what is inside
// `<…>`: every pair in a type, type arguments of a call in an expression.
export function endOf(c, from, { level, column, stops = [';'], limit = c.toks.length, angles }) {
  for (let k = from; k < limit; k++) {
    if (k > from && startsLine(c, k, level, column)) return k - 1;
    if (angles === 'expression' && c.depth[k] === level && castAt(c, k)) {
      k = typeEnd(c, k + 1, stops, { column }) - 1;
      continue;
    }
    if (c.toks[k].type !== 'punct') continue;
    const angle = !angles
      ? -1
      : angles === 'type'
        ? skipTypeParameters(c, k)
        : typeArgumentsEnd(c, k);
    if (angle > k) {
      k = angle - 1;
      continue;
    }
    if (c.depth[k] === level && stops.includes(c.toks[k].text)) return k;
    if (isClose(c, k) && c.depth[k] < level) return k - 1;
    if (isOpen(c, k)) k = c.match[k];
  }
  return limit - 1;
}

export function splitParams(c, open, close) {
  const params = [];
  let current = null;
  let angle = 0;
  for (let k = open + 1; k < close; k++) {
    const tok = c.toks[k];
    if (tok.type === 'punct' && tok.text === ',' && angle === 0) {
      if (current) params.push(current);
      current = null;
      continue;
    }
    current ??= { from: k, to: k, typeFrom: -1, typeTo: -1, defaulted: false };
    if (isOpen(c, k)) k = c.match[k];
    else if (current.defaulted && typeArgumentsEnd(c, k) > k) k = typeArgumentsEnd(c, k) - 1;
    current.to = k;
    if (current.defaulted || tok.type !== 'punct') {
      if (current.typeFrom >= 0 && !current.defaulted) current.typeTo = k;
      continue;
    }
    if (tok.text === '=' && angle === 0) current.defaulted = true;
    else if (tok.text === ':' && current.typeFrom < 0 && angle === 0) current.typeFrom = k + 1;
    else if (current.typeFrom >= 0) {
      if (tok.text === '<') angle++;
      else if (/^>+$/.test(tok.text)) angle = Math.max(0, angle - tok.text.length);
      current.typeTo = k;
    }
  }
  if (current) params.push(current);
  return params;
}

// The first token after a type that starts at `from`.
export function typeEnd(c, from, stops, { body = false, column }) {
  const level = c.depth[from] ?? 0;
  let angle = 0;
  for (let k = from; k < c.toks.length; k++) {
    if (k > from && startsLine(c, k, level, column)) return k;
    const tok = c.toks[k];
    if (tok.type !== 'punct') continue;
    if (isClose(c, k) && c.depth[k] < level) return k;
    if (tok.text === '<') angle++;
    else if (/^>+$/.test(tok.text)) angle = Math.max(0, angle - tok.text.length);
    else if (angle === 0 && stops.includes(tok.text)) return k;
    else if (body && angle === 0 && tok.text === '{' && endsType(c.toks[k - 1])) return k;
    if (isOpen(c, k)) k = c.match[k];
  }
  return c.toks.length;
}

export function endsType(tok) {
  if (!tok) return false;
  if (tok.type === 'name')
    return !'extends implements keyof typeof in is as satisfies new infer readonly unique asserts'
      .split(' ')
      .includes(tok.text);
  if (tok.type === 'punct') return /^(>+|\)|\]|\})$/.test(tok.text);
  return tok.type === 'str' || tok.type === 'num' || tok.type === 'template';
}

// `f<A, B>(…)`, `new Map<A, B>()` and tag<T>`…`: type arguments, whose commas end nothing.
export function typeArgumentsEnd(c, k) {
  if (at(c, k) !== '<' || c.toks[k].type !== 'punct' || c.toks[k - 1]?.type !== 'name') return -1;
  const end = skipTypeParameters(c, k);
  const next = c.toks[end];
  const call =
    next && (next.text === '(' || (next.type === 'template' && next.text.startsWith('`')));
  return end > k && call ? end : -1;
}

export function skipTypeParameters(c, k) {
  if (at(c, k) !== '<') return k;
  let angle = 0;
  for (let j = k; j < c.toks.length; j++) {
    const tok = c.toks[j];
    if (tok.type !== 'punct') continue;
    if (tok.text === '<') angle++;
    else if (/^>+$/.test(tok.text)) {
      angle -= tok.text.length;
      if (angle <= 0) return j + 1;
    } else if (isOpen(c, j)) j = c.match[j];
    else if (tok.text === ';' || isClose(c, j)) return k;
  }
  return k;
}

// [from, to] of each comma-separated entry inside the bracket that opens at `open`.
export function entries(c, open) {
  const close = c.match[open];
  const list = [];
  let from = open + 1;
  for (let k = open + 1; k < close; k++) {
    if (isOpen(c, k)) k = c.match[k];
    else if (typeArgumentsEnd(c, k) > k) k = typeArgumentsEnd(c, k) - 1;
    else if (c.toks[k].type === 'punct' && c.toks[k].text === ',') {
      if (k > from) list.push([from, k - 1]);
      from = k + 1;
    }
  }
  if (close > from) list.push([from, close - 1]);
  return list;
}

// The same normalization as the TypeScript reader: locals renamed in order of appearance, the
// symbol's own name as $self, property names kept, everything else referenced collected.
export function codeTokens(c, from, to, ownName, ownIndex) {
  const { names: locals, bound } = collectLocals(c, from, to);
  locals.delete(ownName);
  const renamed = new Map();
  const tokens = [];
  const refs = new Set();
  for (let k = from; k <= to; k++) {
    const tok = c.toks[k];
    if (tok.type === 'name' && DROPPED.has(tok.text) && !isProperty(c, k)) continue;
    // TypeScript reads an empty list between two brackets as one empty token; `{}` in JSX and
    // the array type `T[]` have none.
    const arrayType = tok.text === '[' && endsType(c.toks[k - 1]) && !RESERVED.has(at(c, k - 1));
    if (isOpen(c, k) && c.match[k] === k + 1 && !tok.container && !arrayType) {
      tokens.push(tok.text, '');
      continue;
    }
    // A hole in an array, `[, a]`, is an empty token there as well.
    if (tok.text === ',' && ['[', ','].includes(at(c, k - 1)) && at(c, c.parent[k]) === '[')
      tokens.push('');
    let text = tok.text;
    if ((tok.type === 'name' && !RESERVED.has(tok.text)) || tok.type === 'private') {
      if (k === ownIndex) text = '$self';
      else if (!bound.has(k) && isProperty(c, k)) {
        // A property keeps its name.
      } else if (text === ownName) text = '$self';
      else if (locals.has(text)) {
        if (!renamed.has(text)) renamed.set(text, `$${renamed.size}`);
        text = renamed.get(text);
      } else if (!NOT_REFERENCES.has(text)) refs.add(text);
    }
    tokens.push(text);
    // An opening tag without attributes holds an empty attribute list.
    if (tok.tag === 'open' && ['>', '/'].includes(at(c, k + 1))) tokens.push('');
    // A `case x:` without statements of its own ends in an empty list.
    if (tok.text === ':' && (['case', 'default'].includes(word(c, k + 1)) || at(c, k + 1) === '}'))
      tokens.push('');
  }
  return { tokens, refs };
}

function isProperty(c, k) {
  if (c.properties.has(k)) return true;
  const prev = at(c, k - 1);
  if (prev === '.' || prev === '?.') return true;
  // Members of an object or a type are separated by `,`, `;` or a line break; `case x:` and
  // `default:` in a switch are not members.
  const open = c.parent[k];
  const starts = ['{', ',', ';'].includes(prev) || c.toks[k].first;
  if (!starts || at(c, open) !== '{') return false;
  if (at(c, open - 1) === ')' && word(c, c.match[open - 1] - 1) === 'switch') return false;
  const next = at(c, k + 1);
  if (next === ':' || (next === '?' && at(c, k + 2) === ':')) return true;
  return next === '(' && isOpen(c, k + 1) && ['{', ':'].includes(at(c, c.match[k + 1] + 1));
}

// A method declared in a class, an interface or an object literal, not a property read.
function isMethodName(c, k) {
  return c.properties.has(k) || (['{', ','].includes(at(c, k - 1)) && at(c, c.parent[k]) === '{');
}

// Names declared inside a symbol, and where each is declared: `let a, b: T` binds `b` although it
// looks like an object key.
function collectLocals(c, from, to) {
  const names = new Set();
  const bound = new Set();
  const addName = (k) => {
    if (!isName(c, k)) return;
    names.add(c.toks[k].text);
    bound.add(k);
  };
  for (let k = from; k <= to; k++) {
    const tok = c.toks[k];
    const w = word(c, k);
    if ((w === 'const' || w === 'let' || w === 'var') && word(c, k - 1) !== 'as')
      for (let j = k + 1; j > 0 && j <= to; j = nextDeclarator(c, j)) binding(c, j, addName);
    else if (w === 'infer') addName(k + 1);
    else if (w === 'function') addName(at(c, k + 1) === '*' ? k + 2 : k + 1);
    else if (w === 'catch' && at(c, k + 1) === '(') parameters(c, k + 1, addName);
    else if (tok.type === 'punct' && tok.text === '(' && opensParameters(c, k))
      parameters(c, k, addName);
    else if (tok.type === 'name' && at(c, k + 1) === '=>' && arrowParameter(c, k)) addName(k);
    else if (tok.type === 'punct' && tok.text === '<' && opensTypeParameters(c, k))
      typeParameters(c, k, addName);
  }
  return { names, bound };
}

function opensParameters(c, k) {
  if (!isOpen(c, k)) return false;
  const after = at(c, c.match[k] + 1);
  if (after === '=>') return true;
  const prev = c.toks[k - 1];
  const named =
    prev &&
    ((prev.type === 'name' && (!RESERVED.has(prev.text) || prev.text === 'function')) ||
      prev.type === 'private' ||
      /^(>+|\*)$/.test(prev.text));
  if (after === '{') return Boolean(named);
  if (after !== ':') return false;
  // `name(…): T` declares only after `function` or as a method; elsewhere the colon may belong to `?:`.
  const declares =
    prev?.text === 'function' ||
    word(c, k - 2) === 'function' ||
    /^(>+|\*)$/.test(prev?.text ?? '') ||
    (named && isMethodName(c, k - 1));
  if (declares) return true;
  return at(c, typeEnd(c, c.match[k] + 2, ['=>', ';', ',', '='], { column: Infinity })) === '=>';
}

// `x => …` names a parameter; in `(a): T => …` the name before the arrow is the return type.
function arrowParameter(c, k) {
  const prev = at(c, k - 1);
  if (prev === ':') return at(c, k - 2) !== ')';
  return [
    '',
    '(',
    ',',
    '=',
    '[',
    '?',
    '=>',
    '{',
    ';',
    '||',
    '&&',
    '??',
    'return',
    'async',
  ].includes(prev);
}

// `as T` and `satisfies T` (not `as const`) are followed by a type, whose commas end nothing.
function castAt(c, k) {
  return ['as', 'satisfies'].includes(word(c, k)) && word(c, k + 1) !== 'const';
}

// The first token of the next declarator in `let a = 1, b = 2`, or -1 after the last one.
function nextDeclarator(c, j) {
  const level = c.depth[j];
  for (let k = j; k < c.toks.length; k++) {
    if (
      k > j &&
      c.toks[k].first &&
      c.depth[k] === level &&
      !CONTINUES.has(at(c, k)) &&
      !isClose(c, k)
    )
      return -1;
    if (c.toks[k].type !== 'punct') {
      if (c.depth[k] === level && ['in', 'of'].includes(word(c, k))) return -1;
      if (c.depth[k] === level && castAt(c, k))
        k = typeEnd(c, k + 1, ['=', ',', ';'], { column: Infinity }) - 1;
      continue;
    }
    if (isClose(c, k) && c.depth[k] < level) return -1;
    if (c.depth[k] !== level) continue;
    if (at(c, k) === ':') k = typeEnd(c, k + 1, ['=', ',', ';'], { column: Infinity }) - 1;
    else if (typeArgumentsEnd(c, k) > k) k = typeArgumentsEnd(c, k) - 1;
    else if (at(c, k) === ',') return k + 1;
    else if (at(c, k) === ';') return -1;
    else if (isOpen(c, k)) k = c.match[k];
  }
  return -1;
}

function parameters(c, open, addName) {
  if (!isOpen(c, open)) return;
  for (const param of splitParams(c, open, c.match[open])) {
    let k = param.from;
    while (
      ['public', 'private', 'protected', 'readonly', 'override'].includes(word(c, k)) &&
      k < param.to
    )
      k++;
    if (at(c, k) === '...') k++;
    binding(c, k, addName);
  }
}

function binding(c, k, addName) {
  const tok = c.toks[k];
  if (!tok) return;
  if (tok.type === 'name') {
    addName(k);
    return;
  }
  if (!isOpen(c, k) || (tok.text !== '{' && tok.text !== '[')) return;
  for (const [a, b] of entries(c, k)) {
    if (at(c, a) === '...') binding(c, a + 1, addName);
    else if (tok.text === '[') binding(c, a, addName);
    else {
      // `key: target` binds the target; a lone name binds itself, also when a default follows.
      const keyEnd = at(c, a) === '[' && isOpen(c, a) ? c.match[a] : a;
      binding(c, at(c, keyEnd + 1) === ':' && keyEnd + 1 <= b ? keyEnd + 2 : a, addName);
    }
  }
}

function opensTypeParameters(c, k) {
  const prev = c.toks[k - 1];
  if (prev?.type === 'name' && ['function', 'class', 'interface', 'type'].includes(word(c, k - 2)))
    return true;
  if (prev?.type === 'name' && c.properties.has(k - 1)) return true;
  const end = skipTypeParameters(c, k);
  return (
    end > k &&
    at(c, end) === '(' &&
    ['=', '(', ',', ':', '=>', 'return', 'async', ''].includes(prev?.text ?? '')
  );
}

function typeParameters(c, k, addName) {
  const end = skipTypeParameters(c, k);
  for (let j = k + 1; j < end - 1; j++) {
    if (isOpen(c, j)) j = c.match[j];
    else if (['<', ','].includes(at(c, j - 1)) && [',', '>', '=', 'extends'].includes(at(c, j + 1)))
      addName(j);
  }
}
