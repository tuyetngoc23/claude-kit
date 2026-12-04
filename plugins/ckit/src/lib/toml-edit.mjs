// Changes single values in a TOML file and leaves every other byte as it is. A scanner, not a
// parser: values stay text, and a key written in a form it does not edit makes it refuse.

export class TomlError extends Error {}

const BARE = /^[A-Za-z0-9_-]+$/;

const keyText = (name) => (BARE.test(name) ? name : JSON.stringify(name));
const dotted = (path) => path.map(keyText).join('.');
const startsWith = (path, prefix) =>
  prefix.length <= path.length && prefix.every((name, index) => path[index] === name);
const lineOf = (text, offset) => text.slice(0, offset).split('\n').length;

// One line per value; `JSON.stringify` writes a string the way a TOML basic string is written.
export function tomlValue(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(', ')}]`;
  if (value === null || typeof value !== 'object') return String(value);
  const pairs = Object.entries(value).map(([key, item]) => `${keyText(key)} = ${tomlValue(item)}`);
  return pairs.length ? `{ ${pairs.join(', ')} }` : '{}';
}

function scan(text) {
  let at = text.startsWith('﻿') ? 1 : 0;
  let table = { path: [], array: false, line: 1, end: at, entries: [] };
  const tables = [table];
  const fail = (what) => {
    throw new TomlError(`line ${lineOf(text, at)}: ${what}`);
  };
  const blank = () => {
    while (text[at] === ' ' || text[at] === '\t') at++;
  };
  const comment = () => {
    while (at < text.length && text[at] !== '\n') at++;
  };
  const gap = () => {
    while (at < text.length) {
      if (' \t\r\n'.includes(text[at])) at++;
      else if (text[at] === '#') comment();
      else return;
    }
  };
  const lineEnd = () => {
    blank();
    if (text[at] === '#') comment();
    if (text[at] === '\r') at++;
    if (at < text.length && text[at] !== '\n') fail('text follows a value on the same line');
    if (at < text.length) at++;
  };
  const string = () => {
    const quote = text[at];
    const long = text.startsWith(quote.repeat(3), at);
    at += long ? 3 : 1;
    for (;;) {
      if (at >= text.length || (!long && text[at] === '\n')) fail('a string is not closed');
      if (text[at] === '\\' && quote === '"') at += 2;
      else if (!long && text[at] === quote) return void at++;
      else if (long && text.startsWith(quote.repeat(3), at)) {
        at += 3;
        // Up to two quotes may sit right before the closing three.
        while (text[at] === quote) at++;
        return;
      } else at++;
    }
  };
  const keyPath = () => {
    const path = [];
    for (;;) {
      blank();
      const from = at;
      if (text[at] === '"' || text[at] === "'") {
        string();
        path.push(unquote(text.slice(from, at)));
      } else {
        while (at < text.length && BARE.test(text[at])) at++;
        if (at === from) fail('a key is missing');
        path.push(text.slice(from, at));
      }
      blank();
      if (text[at] !== '.') return path;
      at++;
    }
  };
  const list = (close, item) => {
    at++;
    for (;;) {
      gap();
      if (text[at] === close) return void at++;
      item();
      gap();
      if (text[at] === ',') at++;
      else if (text[at] !== close) fail(`"," or "${close}" is missing`);
    }
  };
  const pair = () => {
    keyPath();
    if (text[at] !== '=') fail('"=" is missing');
    at++;
    blank();
    value();
  };
  const value = () => {
    if (text[at] === '"' || text[at] === "'") return string();
    if (text[at] === '[') return list(']', value);
    if (text[at] === '{') return list('}', pair);
    const from = at;
    while (at < text.length && !',]}#\n'.includes(text[at])) at++;
    while (at > from && ' \t\r'.includes(text[at - 1])) at--;
    if (at === from) fail('a value is missing');
  };

  for (gap(); at < text.length; gap()) {
    const start = text.lastIndexOf('\n', at - 1) + 1;
    const line = lineOf(text, at);
    if (text[at] === '[') {
      const array = text[at + 1] === '[';
      at += array ? 2 : 1;
      const path = keyPath();
      if (!text.startsWith(array ? ']]' : ']', at)) fail('a table header is not closed');
      at += array ? 2 : 1;
      lineEnd();
      table = { path, array, line, end: at, entries: [] };
      tables.push(table);
    } else {
      const key = keyPath();
      if (text[at] !== '=') fail('"=" is missing');
      at++;
      blank();
      const valueStart = at;
      value();
      const valueEnd = at;
      lineEnd();
      table.entries.push({ key, line, start, valueStart, valueEnd, end: at });
    }
  }
  return tables;
}

function unquote(quoted) {
  if (quoted[0] === "'") return quoted.slice(1, -1);
  try {
    return JSON.parse(quoted);
  } catch {
    return quoted.slice(1, -1);
  }
}

// The one entry `[table]` + `key = value` for this path, and the table to add it to. Any other
// way the file reaches the same path (dotted key, inline table, a second header) is refused.
function locate(text, target) {
  const tablePath = target.slice(0, -1);
  const refuse = (line, how) => {
    throw new TomlError(
      `line ${line}: ${dotted(target)} is ${how}; ckit only changes a plain \`key = value\` line under a [table] header`,
    );
  };
  let home = null;
  let found = null;
  for (const table of scan(text)) {
    const here = table.path.length === tablePath.length && startsWith(table.path, tablePath);
    if (table.array && startsWith(target, table.path)) refuse(table.line, 'inside a [[table]]');
    if (startsWith(table.path, target)) refuse(table.line, 'a table');
    if (here && home) refuse(table.line, 'in a table that has two headers');
    if (here) home = table;
    for (const entry of table.entries) {
      const full = [...table.path, ...entry.key];
      if (here && entry.key.length === 1 && entry.key[0] === target.at(-1)) {
        if (found) refuse(entry.line, 'set twice');
        found = entry;
      } else if (startsWith(target, full))
        refuse(entry.line, 'set through a dotted key or an inline table');
      else if (startsWith(full, target)) refuse(entry.line, 'a table');
      else if (table.path.length < tablePath.length && startsWith(full.slice(0, -1), tablePath))
        refuse(entry.line, 'in a table that a dotted key defines');
    }
  }
  return { found, home };
}

export function tomlGet(text, target) {
  const { found } = locate(text, target);
  return found ? text.slice(found.valueStart, found.valueEnd) : null;
}

// `raw` is TOML text. A new key goes after the last key of its table, a new table at the end.
export function tomlSet(text, target, raw) {
  const { found, home } = locate(text, target);
  if (found) return text.slice(0, found.valueStart) + raw + text.slice(found.valueEnd);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const line = `${keyText(target.at(-1))} = ${raw}${eol}`;
  if (home) {
    const at = home.entries.at(-1)?.end ?? home.end;
    const glue = at > 0 && !'\n﻿'.includes(text[at - 1]) ? eol : '';
    return text.slice(0, at) + glue + line + text.slice(at);
  }
  const spaced = text.trim() === '' || /(\r?\n){2}$/.test(text);
  const glue = spaced ? '' : text.endsWith('\n') ? eol : eol + eol;
  return `${text}${glue}[${dotted(target.slice(0, -1))}]${eol}${line}`;
}

export function tomlRemove(text, target) {
  const { found } = locate(text, target);
  return found ? text.slice(0, found.start) + text.slice(found.end) : text;
}
