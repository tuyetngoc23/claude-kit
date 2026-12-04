const STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'of',
  'for',
  'to',
  'in',
  'on',
  'at',
  'by',
  'with',
  'from',
  'and',
  'or',
  'as',
  'do',
  'handle',
  'util',
  'helper',
  'service',
  'component',
  'pipe',
  'directive',
  'model',
  'const',
  'constant',
  'config',
  'data',
  'value',
  'item',
  'info',
]);
const ABBREVIATIONS = {
  img: 'image',
  btn: 'button',
  msg: 'message',
  cfg: 'config',
  desc: 'description',
  num: 'number',
  qty: 'quantity',
  amt: 'amount',
  addr: 'address',
  idx: 'index',
  len: 'length',
  str: 'string',
  obj: 'object',
  arr: 'array',
  val: 'value',
  err: 'error',
  req: 'request',
  res: 'response',
  resp: 'response',
  prev: 'previous',
  cur: 'current',
  curr: 'current',
  ctx: 'context',
  evt: 'event',
  param: 'parameter',
  arg: 'argument',
  cnt: 'count',
};
const VERB_ALIASES = {
  fetch: 'get',
  load: 'get',
  read: 'get',
  find: 'get',
  retrieve: 'get',
  query: 'get',
  add: 'create',
  build: 'create',
  make: 'create',
  generate: 'create',
  edit: 'update',
  patch: 'update',
  modify: 'update',
  change: 'update',
  set: 'update',
  remove: 'delete',
  clear: 'delete',
  destroy: 'delete',
  check: 'validate',
  verify: 'validate',
  calculate: 'compute',
  calc: 'compute',
};
const VERBS = new Set([
  ...Object.values(VERB_ALIASES),
  'format',
  'parse',
  'convert',
  'map',
  'save',
  'open',
  'close',
  'toggle',
  'select',
  'sort',
  'filter',
  'apply',
  'reset',
  'show',
  'hide',
  'render',
  'submit',
  'emit',
  'refresh',
  'normalize',
  'resolve',
  'transform',
]);
const PREDICATES = new Set(['is', 'has', 'can', 'should']);
const GENERIC_SHAPE = new Set(['id', 'name', 'label', 'value', 'key', 'code', 'type', 'title']);
// Types and constants are compared by their members or values instead, so `{ id; name }` stays quiet.
const BODY_KINDS = new Set(['function', 'method', 'class']);
const NO_FEATURE = new Set();

export function words(text) {
  const out = [];
  const parts = String(text ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  for (const part of parts) {
    if (!part || /^\d+$/.test(part)) continue;
    const stemmed = stem(ABBREVIATIONS[part] ?? part);
    const word = VERB_ALIASES[stemmed] ?? ABBREVIATIONS[stemmed] ?? stemmed;
    if (!STOP_WORDS.has(word) && !out.includes(word)) out.push(word);
  }
  return out;
}

// Returns { score, reason } when `own` probably duplicates `other`, else null. Thresholds are
// strict on purpose: a missed duplicate costs less than a warning nobody trusts.
export function compareSymbols(own, other) {
  if (own.rel === other.rel && own.key === other.key) return null;
  if (own.refs.has(other.name) || other.refs.has(own.name)) return null;
  if (BODY_KINDS.has(own.kind) && BODY_KINDS.has(other.kind)) {
    if (own.norm === other.norm && own.tokens.length >= 12)
      return { score: 1, reason: 'same body' };
    const body = shingleJaccard(own.tokens, other.tokens, 4);
    if (body >= 0.8) return { score: round(body), reason: 'near-identical body' };
  }
  if (own.kind === 'method' || other.kind === 'method') return null;
  if (group(own) !== group(other)) return null;
  const shape = jaccard(own.shape, other.shape);
  if (
    Math.min(own.shape.length, other.shape.length) >= 2 &&
    shape >= 0.8 &&
    own.shape.some((part) => !GENERIC_SHAPE.has(part) && other.shape.includes(part))
  )
    return { score: round(shape), reason: group(own) === 'value' ? 'same values' : 'same shape' };
  const name = nameScore(own, other);
  const signature = signatureScore(own, other);
  if (name >= 0.5 && signature !== null && signature >= 0.5)
    return { score: round((name + signature) / 2), reason: 'similar name and signature' };
  if (name >= 0.85 && signature === null)
    return { score: round(name), reason: 'near-identical name' };
  return null;
}

// Commas separate queries; a symbol scores its best query.
export function rankLike(query, symbols, { limit = 8, min = 0.35 } = {}) {
  const queries = String(query)
    .split(',')
    .map(words)
    .filter((list) => list.length);
  if (!queries.length) return [];
  return symbols
    .map((symbol) => ({
      symbol,
      score: round(Math.max(...queries.map((list) => likeScore(list, symbol)))),
    }))
    .filter((match) => match.score >= min)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.symbol.rel.localeCompare(b.symbol.rel) ||
        a.symbol.line - b.symbol.line,
    )
    .slice(0, limit);
}

export function nameScore(a, b) {
  const feature = new Set([...featureWords(a.rel), ...featureWords(b.rel)]);
  const left = words(a.name);
  const right = words(b.name);
  let shared = 0;
  let total = 0;
  let strong = false;
  for (const word of new Set([...left, ...right])) {
    const weight = weightOf(word, feature);
    total += weight;
    if (left.includes(word) && right.includes(word)) {
      shared += weight;
      strong ||= weight >= 0.5;
    }
  }
  return strong && total ? shared / total : 0;
}

function signatureScore(a, b) {
  if (group(a) === 'callable') {
    const params =
      a.paramTypes === null || b.paramTypes === null
        ? 0.5
        : jaccard(words(a.paramTypes), words(b.paramTypes), 1);
    const returns =
      a.returnType === null || b.returnType === null
        ? 0.5
        : jaccard(words(a.returnType), words(b.returnType), 1);
    return Math.min(params, returns);
  }
  return a.shape.length && b.shape.length ? jaccard(a.shape, b.shape) : null;
}

function likeScore(query, symbol) {
  const name = new Set(words(symbol.name));
  const signature = new Set(words(symbol.signature));
  const context = new Set([...words(symbol.doc), ...[...symbol.refs].flatMap(words)]);
  return Math.max(
    coverage(query, name),
    0.7 * coverage(query, signature),
    0.4 * coverage(query, context),
  );
}

function coverage(query, found) {
  let hit = 0;
  let total = 0;
  for (const word of query) {
    const weight = weightOf(word, NO_FEATURE);
    total += weight;
    if (found.has(word)) hit += weight;
  }
  return total ? hit / total : 0;
}

function group(symbol) {
  if (symbol.kind === 'function' || symbol.kind === 'method') return 'callable';
  if (symbol.kind === 'class') return `class:${symbol.role}`;
  return symbol.kind === 'const' ? 'value' : 'type';
}

function weightOf(word, feature) {
  if (PREDICATES.has(word)) return 0.2;
  if (feature.has(word)) return 0.3;
  return VERBS.has(word) ? 0.5 : 1;
}

function featureWords(rel) {
  const folder = /(?:^|\/)(?:features|pages|modules|domains)\/([^/]+)\//.exec(rel ?? '')?.[1];
  return folder ? words(folder) : [];
}

function stem(word) {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(sh|ch|x|z|ss)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !/(ss|us|is)$/.test(word)) return word.slice(0, -1);
  return word;
}

function jaccard(left, right, whenBothEmpty = 0) {
  const a = new Set(left);
  const b = new Set(right);
  if (!a.size && !b.size) return whenBothEmpty;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return shared / (a.size + b.size - shared);
}

function shingleJaccard(left, right, size) {
  if (left.length < 30 || right.length < 30) return 0;
  const shingles = (tokens) => {
    const set = new Set();
    for (let i = 0; i + size <= tokens.length; i++)
      set.add(tokens.slice(i, i + size).join('\u0001'));
    return set;
  };
  return jaccard(shingles(left), shingles(right));
}

function round(value) {
  return Math.round(value * 100) / 100;
}
