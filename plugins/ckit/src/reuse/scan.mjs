// Reads top-level declarations without TypeScript, for projects that have none. It expects formatted
// code: a top-level statement starts at column 0 of its line or follows a semicolon.
import { tokenize } from '../lib/js-lexer.mjs';
import {
  classSignature,
  compact,
  hasLineIn,
  INPUT_CALLS,
  OUTPUT_CALLS,
  ROLES,
  roleFromFileName,
  SKIPPED_MEMBERS,
} from './common.mjs';
import {
  at,
  brackets,
  codeTokens,
  endOf,
  endsType,
  entries,
  isName,
  isOpen,
  skipTypeParameters,
  splitParams,
  typeEnd,
  word,
} from './scan-parts.mjs';

const MEMBER_MODIFIERS = new Set(
  'public private protected static readonly abstract override declare async accessor'.split(' '),
);

const NAMED = new Set(['name', 'private', 'str', 'num']);

export function scanSymbols(text, { fileName = 'file.ts', changed = null } = {}) {
  const { tokens, comments } = tokenize(text, { fileName });
  const c = {
    text,
    toks: tokens,
    comments,
    fileName,
    symbols: [],
    properties: new Set(),
    sorted: changed ? [...changed].sort((a, b) => a - b) : null,
    ...brackets(tokens),
  };
  for (let i = 0; i < tokens.length;) {
    const next = startsStatement(c, i) ? readStatement(c, i) : i + 1;
    i = Math.max(next, i + 1);
  }
  return c.symbols;
}

const source = (c, from, to) => (to < from ? '' : c.text.slice(c.toks[from].pos, c.toks[to].end));

const touches = (c, first, last) => !c.sorted || hasLineIn(c.sorted, first, last);

const isStringLike = (tok) =>
  tok?.type === 'str' ||
  (tok?.type === 'template' && /^`[\s\S]*`$/.test(tok.text) && tok.text.length > 1);

const unquote = (raw) => raw.replace(/^['"`]|['"`]$/g, '');

const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

// The value of a string literal, escapes resolved, as TypeScript's `.text` gives it.
const cooked = (raw) =>
  unquote(raw).replace(
    /\\(u\{[\da-fA-F]+\}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|\r\n|[\s\S])/g,
    (_, code) => {
      if (/^[ux]/.test(code) && code.length > 1)
        return String.fromCodePoint(parseInt(code.replace(/^u\{?|^x|\}$/g, ''), 16));
      if (code === '\r\n' || [10, 13, 0x2028, 0x2029].includes(code.charCodeAt(0))) return '';
      return ESCAPES[code] ?? code;
    },
  );

function startsStatement(c, i) {
  const tok = c.toks[i];
  if (c.depth[i] !== 0 || (tok.type !== 'name' && tok.text !== '@')) return false;
  if (tok.first && tok.col === 0) return true;
  // After `;` or a closed block on the same line, as in minified code.
  return [';', '}'].includes(at(c, i - 1)) && c.depth[i - 1] === 0;
}

function readStatement(c, i) {
  let k = i;
  const decorators = [];
  while (at(c, k) === '@') {
    const decorator = readDecorator(c, k);
    decorators.push(decorator);
    k = decorator.end;
  }
  let exported = false;
  for (;;) {
    const w = word(c, k);
    if (w === 'export') exported = true;
    else if (!(w === 'default' && exported) && !(w === 'abstract' && word(c, k + 1) === 'class'))
      break;
    k++;
  }
  const w = word(c, k);
  if (w === 'declare') return endOf(c, k, { level: 0, column: 0 }) + 1;
  if (w === 'async' && word(c, k + 1) === 'function') return readFunction(c, i, k + 1, exported);
  if (w === 'function') return readFunction(c, i, k, exported);
  if (w === 'class') return readClass(c, i, k, exported, decorators);
  if (w === 'const' && word(c, k + 1) === 'enum') return readEnum(c, i, k + 1, exported);
  if (w === 'const' || w === 'let' || w === 'var') return readVariables(c, i, k, exported);
  if (w === 'interface' && isName(c, k + 1)) return readInterface(c, i, k, exported);
  if (w === 'type' && isName(c, k + 1) && ['=', '<'].includes(at(c, k + 2)))
    return readTypeAlias(c, i, k, exported);
  if (w === 'enum' && isName(c, k + 1)) return readEnum(c, i, k, exported);
  return k;
}

function readDecorator(c, k) {
  let j = k + 1;
  const name = [];
  while (c.toks[j]?.type === 'name') {
    name.push(c.toks[j].text);
    j++;
    if (at(c, j) !== '.') break;
    j++;
  }
  const args = isOpen(c, j) && at(c, j) === '(' ? [j, c.match[j]] : null;
  return { name: name.join('.'), args, end: args ? args[1] + 1 : j };
}

function readFunction(c, start, k, exported) {
  let j = k + 1;
  if (at(c, j) === '*') j++;
  if (!isName(c, j)) return j;
  const nameIndex = j;
  const name = c.toks[j].text;
  j = skipTypeParameters(c, j + 1);
  if (at(c, j) !== '(' || !isOpen(c, j)) return j;
  const parts = callableParts(c, j, name, '', 0);
  if (parts.body < 0) return parts.next;
  const end = c.match[parts.body];
  add(
    c,
    { start, end, nameIndex, docAt: start },
    { key: name, name, kind: 'function', exported, ...parts.fields },
  );
  return end + 1;
}

function readVariables(c, start, k, exported) {
  let j = k + 1;
  for (;;) {
    if (isName(c, j)) {
      const nameIndex = j++;
      if (at(c, j) === '!') j++;
      let type = null;
      if (at(c, j) === ':') {
        const end = typeEnd(c, j + 1, ['=', ',', ';'], { column: 0 });
        type = source(c, j + 1, end - 1);
        j = end;
      }
      let init = null;
      if (at(c, j) === '=') {
        const to = expressionEnd(c, j + 1);
        if (to > j) init = { from: j + 1, to };
        j = Math.max(to + 1, j + 1);
      }
      addVariable(c, start, nameIndex, type, init, exported, j - 1);
    } else j = expressionEnd(c, j) + 1;
    if (at(c, j) === ',' && c.depth[j] === 0) j++;
    else return at(c, j) === ';' && c.depth[j] === 0 ? j + 1 : j;
  }
}

// The last token of an initializer at the top level: arrow heads are skipped first, because their
// type parameters and return types may hold commas.
function expressionEnd(c, from) {
  const head = arrowHead(c, from);
  const end = endOf(c, head ? head.arrow + 1 : from, {
    level: 0,
    column: 0,
    stops: [';', ','],
    angles: 'expression',
  });
  return at(c, end) === ';' || at(c, end) === ',' ? end - 1 : end;
}

function addVariable(c, start, nameIndex, type, init, exported, last) {
  const name = c.toks[nameIndex].text;
  const core = init && unwrap(c, init.from, init.to);
  const callable = core && callableAt(c, core.from, name);
  add(
    c,
    { start: nameIndex, end: Math.max(last, nameIndex), nameIndex, docAt: start },
    {
      key: name,
      name,
      kind: callable ? 'function' : 'const',
      exported,
      ...(callable ?? {
        shape: core ? valueShape(c, core.from, core.to) : [],
        signature: `${name}${type ? `: ${type}` : ''} = ${core ? source(c, core.from, core.to) : ''}`,
      }),
    },
  );
}

// Drops `as T`, `satisfies T` and parentheses around the whole initializer, as TypeScript's
// reader does before it decides whether a constant holds a function.
function unwrap(c, from, to) {
  for (;;) {
    let cut = -1;
    for (let k = from + 1; k <= to && cut < 0; k++) {
      if (isOpen(c, k)) k = c.match[k];
      else if (c.depth[k] === c.depth[from] && ['as', 'satisfies'].includes(word(c, k))) cut = k;
    }
    if (cut > from) to = cut - 1;
    else if (at(c, from) === '(' && c.match[from] === to && to > from + 1) {
      from += 1;
      to -= 1;
    } else return { from, to };
  }
}

function callableAt(c, from, label) {
  let j = from;
  if (word(c, j) === 'async' && word(c, j + 1) === 'function') j++;
  if (word(c, j) === 'function') {
    j++;
    if (at(c, j) === '*') j++;
    if (isName(c, j)) j++;
    j = skipTypeParameters(c, j);
    return at(c, j) === '(' && isOpen(c, j) ? callableParts(c, j, label, '', 0).fields : null;
  }
  const head = arrowHead(c, from);
  if (!head) return null;
  if (head.param !== undefined)
    return { paramTypes: null, returnType: null, signature: `${label}(${at(c, head.param)})` };
  return callableParts(c, head.open, label, '', 0).fields;
}

function arrowHead(c, from) {
  let j = from;
  if (word(c, j) === 'async' && c.toks[j + 1] && !c.toks[j + 1].first) j++;
  if (c.toks[j]?.type === 'name' && at(c, j + 1) === '=>') return { param: j, arrow: j + 1 };
  j = skipTypeParameters(c, j);
  if (at(c, j) !== '(' || !isOpen(c, j)) return null;
  let k = c.match[j] + 1;
  if (at(c, k) === ':') k = typeEnd(c, k + 1, ['=>', ';', ',', '='], { column: Infinity });
  return at(c, k) === '=>' ? { open: j, arrow: k } : null;
}

// Parameters, return type and body of the callable whose parameter list opens at `open`.
function callableParts(c, open, label, accessor, column) {
  const close = c.match[open];
  const params = splitParams(c, open, close);
  let next = close + 1;
  let returnType = null;
  if (at(c, next) === ':') {
    const end = typeEnd(c, next + 1, ['=>', ';', ',', '='], { body: true, column });
    returnType = source(c, next + 1, end - 1);
    next = end;
  }
  const annotated = params.every((param) => param.typeFrom >= 0 && param.typeTo >= param.typeFrom);
  return {
    body: at(c, next) === '{' && isOpen(c, next) ? next : -1,
    next,
    fields: {
      paramTypes: annotated
        ? params.map((param) => source(c, param.typeFrom, param.typeTo)).join(' ')
        : null,
      returnType,
      signature: `${accessor}${label}(${params.map((param) => source(c, param.from, param.to)).join(', ')})${returnType ? `: ${returnType}` : ''}`,
    },
  };
}

function readClass(c, start, k, exported, decorators) {
  if (!isName(c, k + 1)) return k + 1;
  const nameIndex = k + 1;
  const name = c.toks[nameIndex].text;
  const open = findBody(c, skipTypeParameters(c, k + 2));
  if (open < 0) return k + 2;
  const close = c.match[open];
  const { role, selector } = classRole(c, decorators);
  const members = readMembers(c, open, close, name, role, exported);
  const symbol = add(
    c,
    { start, end: close, nameIndex, docAt: start },
    {
      key: name,
      name,
      kind: 'class',
      role,
      exported,
      shape: [...members.inputs, ...members.outputs].sort(),
      signature: classSignature({ role, selector, name, ...members }),
    },
  );
  symbol.touched = touches(c, c.toks[start].line, c.toks[open].line) || members.apiTouched;
  for (const method of members.methods) add(c, method.range, method.fields);
  return close + 1;
}

function findBody(c, from) {
  for (let k = from; k < c.toks.length; k++) {
    const tok = c.toks[k];
    if (tok.type !== 'punct') continue;
    if (tok.text === ';') return -1;
    if (tok.text === '{' && endsType(c.toks[k - 1])) return isOpen(c, k) ? k : -1;
    if (isOpen(c, k)) k = c.match[k];
  }
  return -1;
}

function classRole(c, decorators) {
  for (const decorator of decorators) {
    const role = decorator.args && ROLES[decorator.name];
    if (!role) continue;
    let selector = '';
    const config = decorator.args[0] + 1;
    if (at(c, config) === '{' && isOpen(c, config))
      for (const [a, b] of entries(c, config)) {
        const key = word(c, a);
        const wanted = key === 'selector' || (role === 'pipe' && key === 'name');
        if (wanted && at(c, a + 1) === ':' && b === a + 2 && isStringLike(c.toks[b]))
          selector = cooked(c.toks[b].text);
      }
    return { role, selector };
  }
  return { role: roleFromFileName(c.fileName), selector: '' };
}

function readMembers(c, open, close, className, role, exported) {
  const level = c.depth[open] + 1;
  const result = { inputs: [], outputs: [], apiTouched: false, methods: [] };
  const seen = new Set();
  let j = open + 1;
  while (j < close) {
    if (c.depth[j] !== level || at(c, j) === ';') {
      j++;
      continue;
    }
    const start = j;
    const column = c.toks[j].col;
    const decorators = [];
    while (at(c, j) === '@') {
      const decorator = readDecorator(c, j);
      decorators.push(decorator);
      j = decorator.end;
    }
    const modifiers = new Set();
    let accessor = '';
    for (;;) {
      const w = word(c, j);
      const next = c.toks[j + 1];
      const named = next && !next.first && (NAMED.has(next.type) || ['[', '*'].includes(next.text));
      if (MEMBER_MODIFIERS.has(w) && named) modifiers.add(w);
      else if ((w === 'get' || w === 'set') && named) accessor = `${w} `;
      else break;
      j++;
    }
    if (at(c, j) === '*') j++;
    const nameToken = c.toks[j];
    if (!nameToken || !NAMED.has(nameToken.type) || j >= close) {
      j = endOf(c, j, { level, column, limit: close }) + 1;
      continue;
    }
    const nameIndex = j++;
    const name = nameToken.text;
    c.properties.add(nameIndex);
    if (at(c, j) === '?' || at(c, j) === '!') j++;
    const params = skipTypeParameters(c, j);
    if (at(c, params) === '(' && isOpen(c, params)) {
      const key = `${className}.${name}`;
      const parts = callableParts(c, params, key, accessor, column);
      const end =
        parts.body >= 0
          ? c.match[parts.body]
          : endOf(c, parts.next, { level, column, limit: close });
      if (parts.body >= 0 && !SKIPPED_MEMBERS.has(name) && !seen.has(key)) {
        seen.add(key);
        const visibility =
          nameToken.type === 'private' || modifiers.has('private')
            ? 'private'
            : modifiers.has('protected')
              ? 'protected'
              : 'public';
        result.methods.push({
          range: { start, end, nameIndex, docAt: start },
          fields: {
            key,
            name,
            container: className,
            kind: 'method',
            role,
            exported: exported && visibility === 'public',
            visibility,
            ...parts.fields,
          },
        });
      }
      j = end + 1;
      continue;
    }
    const end = endOf(c, j, { level, column, limit: close });
    const kind = apiKind(c, decorators, j, end);
    if (kind) {
      (kind === 'input' ? result.inputs : result.outputs).push(name);
      result.apiTouched ||= touches(c, c.toks[start].line, c.toks[end].endLine);
    }
    j = end + 1;
  }
  return result;
}

// `@Input()`/`@Output()`, or a property set to input(), model(), output() or outputFromObservable().
function apiKind(c, decorators, j, end) {
  for (const decorator of decorators) {
    if (decorator.args && decorator.name === 'Input') return 'input';
    if (decorator.args && decorator.name === 'Output') return 'output';
  }
  let k = j;
  if (at(c, k) === ':') k = typeEnd(c, k + 1, ['=', ';'], { column: Infinity });
  if (at(c, k) !== '=') return null;
  const base = word(c, k + 1);
  if (!INPUT_CALLS.has(base) && !OUTPUT_CALLS.has(base)) return null;
  let call = k + 2;
  if (at(c, call) === '.' && c.toks[call + 1]?.type === 'name') call += 2;
  call = skipTypeParameters(c, call);
  const last = at(c, end) === ';' ? end - 1 : end;
  if (at(c, call) !== '(' || c.match[call] !== last) return null;
  return INPUT_CALLS.has(base) ? 'input' : 'output';
}

function readInterface(c, start, k, exported) {
  const nameIndex = k + 1;
  const name = c.toks[nameIndex].text;
  const open = findBody(c, skipTypeParameters(c, k + 2));
  if (open < 0) return k + 2;
  const close = c.match[open];
  const members = typeMembers(c, open, close);
  add(
    c,
    { start, end: close, nameIndex, docAt: start },
    {
      key: name,
      name,
      kind: 'interface',
      exported,
      shape: [...members].sort(),
      signature: `interface ${name} { ${members.join('; ')} }`,
    },
  );
  return close + 1;
}

function readTypeAlias(c, start, k, exported) {
  const nameIndex = k + 1;
  const name = c.toks[nameIndex].text;
  const equals = skipTypeParameters(c, k + 2);
  if (at(c, equals) !== '=') return equals;
  const last = endOf(c, equals + 1, { level: 0, column: 0 });
  const to = at(c, last) === ';' ? last - 1 : last;
  if (to <= equals) return last + 1;
  add(
    c,
    { start, end: last, nameIndex, docAt: start },
    {
      key: name,
      name,
      kind: 'type',
      exported,
      shape: typeShape(c, equals + 1, to),
      signature: `type ${name} = ${source(c, equals + 1, to)}`,
    },
  );
  return last + 1;
}

function readEnum(c, start, k, exported) {
  const nameIndex = k + 1;
  if (!isName(c, nameIndex) || at(c, k + 2) !== '{' || !isOpen(c, k + 2)) return k + 1;
  const name = c.toks[nameIndex].text;
  const members = [];
  for (const [a] of entries(c, k + 2))
    if (NAMED.has(c.toks[a].type)) {
      members.push(c.toks[a].text);
      c.properties.add(a);
    }
  const close = c.match[k + 2];
  add(
    c,
    { start, end: close, nameIndex, docAt: start },
    {
      key: name,
      name,
      kind: 'enum',
      exported,
      shape: [...members].sort(),
      signature: `enum ${name} { ${members.join(', ')} }`,
    },
  );
  return close + 1;
}

// Member names of an interface or a type literal.
function typeMembers(c, open, close) {
  const level = c.depth[open] + 1;
  const names = [];
  let k = open + 1;
  while (k < close) {
    if (at(c, k) === ';' || at(c, k) === ',') {
      k++;
      continue;
    }
    let j = k;
    while (
      ['readonly', 'get', 'set'].includes(word(c, j)) &&
      NAMED.has(c.toks[j + 1]?.type) &&
      !c.toks[j + 1].first
    )
      j++;
    const next = at(c, j + 1);
    const construct = word(c, j) === 'new' && (next === '(' || next === '<');
    if (NAMED.has(c.toks[j]?.type) && !construct && ['?', ':', '(', '<'].includes(next)) {
      names.push(c.toks[j].text);
      c.properties.add(j);
    }
    const end = endOf(c, j, {
      level,
      column: c.toks[k].col,
      stops: [';', ','],
      limit: close,
      angles: 'type',
    });
    k = Math.max(end + 1, k + 1);
  }
  return names;
}

function typeShape(c, from, to) {
  if (at(c, from) === '{' && c.match[from] === to) return typeMembers(c, from, to).sort();
  const values = [];
  let k = at(c, from) === '|' ? from + 1 : from;
  for (;;) {
    const tok = c.toks[k];
    if (at(c, k) === '-' && c.toks[k + 1]?.type === 'num') {
      values.push(`-${c.toks[k + 1].text}`);
      k += 2;
    } else if (
      isStringLike(tok) ||
      tok?.type === 'num' ||
      ['true', 'false', 'null'].includes(word(c, k))
    ) {
      values.push(isStringLike(tok) ? unquote(tok.text) : tok.text);
      k++;
    } else return [];
    if (k > to) return values.length > 1 ? values.sort() : [];
    if (at(c, k) !== '|') return [];
    k++;
  }
}

function valueShape(c, from, to) {
  const first = c.toks[from];
  const whole = isOpen(c, from) && c.match[from] === to;
  if (whole && first.text === '[')
    return entries(c, from)
      .filter(([a, b]) => a === b && (isStringLike(c.toks[a]) || c.toks[a].type === 'num'))
      .flatMap(([a]) => literalText(c.toks[a]).split(','))
      .map((value) => value.trim())
      .filter(Boolean)
      .sort();
  if (whole && first.text === '{') return objectKeys(c, from).sort();
  if (from === to && isStringLike(first) && cooked(first.text).includes(','))
    return cooked(first.text)
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
      .sort();
  return [];
}

// A number as TypeScript gives it, `0x10` as 16 and `.5` as 0.5; a string with escapes resolved.
function literalText(tok) {
  if (tok.type !== 'num') return cooked(tok.text);
  return /n$/.test(tok.text) ? tok.text : String(Number(tok.text.replace(/_/g, '')));
}

function objectKeys(c, open) {
  const keys = [];
  for (const [a, b] of entries(c, open)) {
    let k = a;
    if (at(c, k) === '...') continue;
    while (
      ['get', 'set', 'async'].includes(word(c, k)) &&
      k < b &&
      !['(', ':', ','].includes(at(c, k + 1))
    )
      k++;
    if (at(c, k) === '*') k++;
    if (at(c, k) === '[' && isOpen(c, k)) keys.push(source(c, k, c.match[k]));
    else if (NAMED.has(c.toks[k]?.type)) keys.push(c.toks[k].text);
  }
  return keys;
}

function add(c, { start, end, nameIndex, docAt }, fields) {
  const { tokens, refs } = codeTokens(c, start, end, fields.name, nameIndex);
  const symbol = {
    container: null,
    role: '',
    visibility: 'public',
    shape: [],
    paramTypes: null,
    returnType: null,
    touched: touches(c, c.toks[start].line, c.toks[end].endLine),
    ...fields,
    line: c.toks[start].line,
    endLine: c.toks[end].endLine,
    doc: docLine(c, docAt),
    norm: tokens.join(' '),
    tokens,
    refs,
    signature: compact(fields.signature),
  };
  c.symbols.push(symbol);
  return symbol;
}

// The first line of the JSDoc closest above a declaration: TypeScript keeps only the last one.
function docLine(c, index) {
  const from = index > 0 ? c.toks[index - 1].end : 0;
  const to = c.toks[index].pos;
  const docs = c.comments.filter(
    (comment) =>
      !comment.line &&
      comment.pos >= from &&
      comment.end <= to &&
      /^\/\*\*(?!\/)/.test(c.text.slice(comment.pos, comment.pos + 4)),
  );
  if (!docs.length) return '';
  const last = docs.at(-1);
  const lines = c.text
    .slice(last.pos + 3, last.end - 2)
    .split(/\r?\n|\r/)
    .map((line) => line.replace(/^\s*\*?\s?/, ''));
  const tag = lines.findIndex((line) => line.trimStart().startsWith('@'));
  const text = (tag < 0 ? lines : lines.slice(0, tag)).join('\n').trim();
  return text ? text.split('\n')[0].slice(0, 120) : '';
}
