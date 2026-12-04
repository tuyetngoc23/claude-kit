import path from 'node:path';
import { tokenize } from '../lib/js-lexer.mjs';

const SCRIPT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const STYLE_EXTENSIONS = new Set(['.scss', '.css', '.less']);
const NON_ENGLISH = /(?![A-Za-z])\p{L}/u;
const DIRECTIVE =
  /^(\/\/\/?|\/\*+|<!--|\{\/\*)\s*(eslint|@ts-|prettier-ignore|istanbul|c8\b|v8 ignore|tslint:|biome-ignore|#region|#endregion|<reference|jshint|global\b|@vitest-environment|@jest-environment)/;
const CODE_PATTERNS = {
  script: [
    /^(import|export)\s+[\w{*]/,
    /^(const|let|var)\s+[\w$]+\s*[=:]/,
    /^(return|throw)\b.*;$/,
    /^(if|for|while|switch)\s*\(.*\)\s*\{?$/,
    /^(await\s+)?[\w$.[\]]+\s*\(.*\)\s*;$/,
    /^[\w$.[\]]+\s*=\s*.+;$/,
    /^this\.[\w$]+.*[;{]$/,
    /^[)}\]]+;?$/,
    /^<\/?[A-Z][\w.]*(\s[^>]*)?\/?>$/,
  ],
  markup: [/^<\/?[a-z][\w-]*(\s[^>]*)?\/?>/, /^\{\{.*\}\}$/, /^@(if|for|switch|defer)\s*\(/],
  style: [
    /^[\w-]+\s*:\s*[^;]+;$/,
    /^[.#&@:]?[\w-][^{]*\{$/,
    /^\}$/,
    /^@(include|extend|use|import|media)\b/,
  ],
};

// Returns { issues, skipped }: `skipped` names the files whose comments could not be parsed.
export function checkComments(entries, { english = true, maxLines = 2, extensions } = {}) {
  const allowed = extensions ? new Set(extensions) : null;
  const issues = [];
  const skipped = [];
  for (const entry of entries) {
    if (entry.current === null || !entry.changed.size) continue;
    const extension = path.extname(entry.rel).toLowerCase();
    if (allowed && !allowed.has(extension)) continue;
    const kind = SCRIPT_EXTENSIONS.has(extension)
      ? 'script'
      : extension === '.html' || extension === '.vue' || extension === '.svelte'
        ? 'markup'
        : STYLE_EXTENSIONS.has(extension)
          ? 'style'
          : null;
    if (!kind) continue;
    const text = entry.current;
    let ranges;
    if (kind === 'script') {
      ranges = scriptComments(text, entry.abs ?? entry.rel);
      if (!ranges) {
        skipped.push(entry.rel);
        continue;
      }
    } else
      ranges = kind === 'markup' ? markupComments(text) : styleComments(text, extension !== '.css');
    for (const block of toBlocks(ranges, text)) {
      if (!touches(block, entry.changed) || DIRECTIVE.test(block.text.trimStart())) continue;
      const at = `${entry.rel}:${block.start}`;
      if (english && NON_ENGLISH.test(block.text.normalize('NFC')))
        issues.push(`${at} non-English comment`);
      const span = block.end - block.start + 1;
      if (span > maxLines) issues.push(`${at} comment spans ${span} lines (max ${maxLines})`);
      if (looksLikeCode(block.text, CODE_PATTERNS[kind])) issues.push(`${at} commented-out code`);
    }
  }
  return { issues, skipped };
}

// The lexer keeps regex, strings, templates and JSX text apart from comments, without TypeScript. A
// file it had to guess in is skipped, so a guess can never fail the check.
function scriptComments(text, file) {
  const { comments, clean } = tokenize(text, { fileName: file });
  return clean ? comments : null;
}

function markupComments(text) {
  return [...text.matchAll(/<!--[\s\S]*?-->/g)].map((match) => ({
    pos: match.index,
    end: match.index + match[0].length,
    line: false,
  }));
}

function styleComments(text, allowLineComments) {
  const ranges = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") {
      const end = text.indexOf(c, i + 1);
      i = end < 0 ? text.length : end;
    } else if (text.startsWith('url(', i)) {
      const end = text.indexOf(')', i);
      i = end < 0 ? text.length : end;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      ranges.push({ pos: i, end: stop, line: false });
      i = stop - 1;
    } else if (allowLineComments && text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? text.length : end;
      ranges.push({ pos: i, end: stop, line: true });
      i = stop - 1;
    }
  }
  return ranges;
}

// Consecutive own-line `//` comments count as one block.
function toBlocks(ranges, text) {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1);
  const lineOf = (pos) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (lineStarts[mid] <= pos) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
  const blocks = [];
  for (const range of ranges) {
    const start = lineOf(range.pos);
    const end = lineOf(Math.max(range.pos, range.end - 1));
    const ownLine = !text.slice(lineStarts[start - 1], range.pos).trim();
    const raw = text.slice(range.pos, range.end);
    const previous = blocks.at(-1);
    if (range.line && ownLine && previous?.line && previous.ownLine && previous.end === start - 1) {
      previous.end = start;
      previous.text += `\n${raw}`;
    } else blocks.push({ start, end, text: raw, line: range.line, ownLine });
  }
  return blocks;
}

function touches(block, changed) {
  for (let line = block.start; line <= block.end; line++) if (changed.has(line)) return true;
  return false;
}

function looksLikeCode(text, patterns) {
  return text.split('\n').some((line) => {
    const content = line
      .replace(/^\s*(\/\/+|\/\*+|\*\/|\*|<!--|\{\/\*)?\s?/, '')
      .replace(/\s*(\*\/|-->|\*\/\})\s*$/, '')
      .trim();
    return content && patterns.some((pattern) => pattern.test(content));
  });
}
