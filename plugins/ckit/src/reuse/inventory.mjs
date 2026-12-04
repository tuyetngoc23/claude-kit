import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  baselineFile,
  isSessionId,
  lastActivity,
  readAbsent,
  readManifest,
  ROOT,
  SESSIONS_DIR,
  sessionDir,
  toRepoPath,
} from '../lib/manifest.mjs';
import { makeMatcher } from '../lib/glob.mjs';
import { compareSymbols } from './similarity.mjs';
import { extractSymbols, readerFor, symbolIndex } from './symbols.mjs';

const MAX_BYTES = 1024 * 1024;
const HISTORY_DAYS = 15;
const MAX_PATHSPECS = 200;
const GENERATED = /@generated|DO NOT EDIT/;
const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SPEC_FILE = /\.(spec|test)\.[cm]?[jt]sx?$/;
const DEFAULT_INCLUDE = ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'];
const DEFAULT_EXCLUDE = [
  '**/*.spec.*',
  '**/*.test.*',
  '**/*.stories.*',
  '**/*.d.ts',
  '**/*.gen.ts',
  '**/node_modules/**',
];
const USES_PATTERN = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)?$/;

export class UsageError extends Error {}

// Read-only view of every uncommitted source declaration, attributed to the sessions that wrote
// it. Git runs with --no-optional-locks and writes nothing, so it never blocks other sessions.
export function buildInventory({ sessionId = null, files = [], config = null } = {}) {
  const me = isSessionId(sessionId) ? sessionId : null;
  const roots = config?.reuse?.roots?.length ? config.reuse.roots : ['.'];
  const matches = makeMatcher({
    include: config?.reuse?.include ?? config?.src?.include ?? DEFAULT_INCLUDE,
    exclude: config?.reuse?.exclude ?? config?.src?.exclude ?? DEFAULT_EXCLUDE,
  });
  const head = git(['rev-parse', '--short', 'HEAD']).trim();
  const changed = parseStatus(
    git(['status', '--porcelain=v1', '-z', '-uall', '--no-renames', '--', ...roots]),
  )
    .filter(({ rel }) => matches(rel))
    .map((entry) => ({ ...entry, text: readSource(entry.rel) }))
    .filter((entry) => entry.text !== null);
  const own = new Set([
    ...(me ? readManifest(me) : []),
    ...files.map((file) => toRepoPath(file, { cwd: process.cwd() })).filter(Boolean),
  ]);
  const modified = changed.filter((entry) => !entry.added).map((entry) => entry.rel);
  const hunks = modified.length
    ? parseHunks(
        git([
          'diff-index',
          '-p',
          '-U0',
          '-a',
          '--no-color',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          '--src-prefix=a/',
          '--dst-prefix=b/',
          'HEAD',
          '--',
          ...pathspecs(modified, roots),
        ]),
      )
    : new Map();
  const headTexts = readHead(modified);
  const commits = lastCommits(
    changed.map((entry) => entry.rel),
    roots,
  );
  const sessions = readSessions();
  const baselines = new Map();
  const baselineIndex = (id, rel) => {
    const key = `${id}\0${rel}`;
    if (!baselines.has(key)) {
      let index;
      try {
        index = symbolIndex(fs.readFileSync(baselineFile(id, rel), 'utf8'), rel);
      } catch {
        index = undefined;
      }
      baselines.set(key, index);
    }
    return baselines.get(key);
  };

  const symbols = [];
  const owners = new Map();
  const unread = [];
  let builtIn = 0;
  for (const entry of changed) {
    const lines = entry.added ? null : (hunks.get(entry.rel) ?? new Set());
    if (lines && !lines.size) continue;
    const candidates = sessions.filter(
      (session) => session.files.has(entry.rel) && session.activity > (commits.get(entry.rel) ?? 0),
    );
    owners.set(entry.rel, {
      mine: own.has(entry.rel),
      by: candidates.map((session) => session.id).filter((id) => id !== me),
    });
    let found;
    let headIndex;
    try {
      found = extractSymbols(entry.text, { fileName: entry.rel, changed: lines });
      headIndex = entry.added ? new Map() : symbolIndex(headTexts.get(entry.rel) ?? '', entry.rel);
    } catch (error) {
      // Said in the summary: a file that cannot be read must not look like a file with nothing new.
      unread.push({ rel: entry.rel, reason: firstLine(error.message) || 'unreadable' });
      continue;
    }
    if (readerFor(entry.rel) === 'built-in') builtIn++;
    for (const symbol of found) {
      if (!symbol.touched) continue;
      const before = headIndex.get(symbol.key);
      if (before === symbol.norm) continue;
      symbols.push({
        ...symbol,
        rel: entry.rel,
        change: before === undefined ? 'new' : 'changed',
        ...attribute(symbol, entry.rel, { candidates, sessionId: me, own, baselineIndex }),
      });
    }
  }
  return {
    head,
    roots,
    files: changed.length,
    own,
    owners,
    activity: new Map(sessions.map((session) => [session.id, session.activity])),
    symbols,
    unread,
    builtIn,
  };
}

// How the files were read, for the summary of `ckit reuse` and the reuse row of `ckit verify`.
export function readerNotes({ unread = [], builtIn = 0 }) {
  const notes = [];
  if (builtIn) notes.push(`built-in reader: ${builtIn} file(s) (no TypeScript)`);
  if (unread.length)
    notes.push(`not read: ${unread.length} file(s) (${unread[0].rel}: ${unread[0].reason})`);
  return notes;
}

// A session may have written a symbol when it touched the file after the file's last commit and
// its baseline (taken at its first edit) did not already hold the symbol's current code.
export function attribute(symbol, rel, { candidates, sessionId, own, baselineIndex }) {
  const writers = candidates
    .filter(
      (session) =>
        session.absent.has(rel) || baselineIndex(session.id, rel)?.get(symbol.key) !== symbol.norm,
    )
    .map((session) => session.id);
  const meCandidate = candidates.some((session) => session.id === sessionId);
  const mine = own.has(rel) && (!meCandidate || writers.includes(sessionId));
  const by = writers.filter((id) => id !== sessionId);
  return { mine, shared: mine && by.length > 0, by: mine || by.length ? by : ['unattributed'] };
}

export function findOverlaps({ symbols }) {
  const mine = symbols.filter((symbol) => symbol.mine && symbol.change === 'new');
  const others = symbols.filter((symbol) => !symbol.mine);
  const overlaps = [];
  for (const own of mine) {
    for (const other of others) {
      const match = compareSymbols(own, other);
      if (match) overlaps.push({ own, other, ...match });
    }
  }
  return overlaps.sort((a, b) => b.score - a.score);
}

// The verify-changes safety net: warns, never fails, never throws.
export function checkReuse({ sessionId = null, files = [], config = null } = {}) {
  try {
    const inventory = buildInventory({ sessionId, files, config });
    const notes = readerNotes(inventory)
      .map((note) => `; ${note}`)
      .join('');
    const ownNew = inventory.symbols.filter((symbol) => symbol.mine && symbol.change === 'new');
    const others = inventory.symbols.filter((symbol) => !symbol.mine);
    if (!ownNew.length) return { status: 'skip', detail: `no new symbols in your changes${notes}` };
    if (!others.length)
      return { status: 'skip', detail: `no other session's uncommitted work${notes}` };
    const overlaps = findOverlaps(inventory);
    if (!overlaps.length)
      return {
        status: 'ok',
        detail: `${ownNew.length} new symbol(s) checked against ${others.length} in progress${notes}`,
      };
    return {
      status: 'warn',
      detail: `${new Set(overlaps.map(({ own }) => own)).size} new symbol(s) look like others' uncommitted work; check with /ckit:parallel-reuse --like <name>${notes}`,
      items: overlaps.map(
        ({ own, other, score, reason }) =>
          `${own.rel}:${own.line} ${own.key} ~ ${other.key} ${other.rel}:${other.line} ${ownerLabel(other, inventory)}: ${reason} (${score})`,
      ),
    };
  } catch (error) {
    return { status: 'skip', detail: `unavailable: ${firstLine(error.message)}` };
  }
}

export function findUses(inventory, query) {
  if (!USES_PATTERN.test(query))
    throw new UsageError(`--uses needs Name or Class.member, got "${query}"`);
  const [name, member] = query.split('.');
  const declared = inventory.symbols.filter((symbol) =>
    member ? symbol.key === query : symbol.name === name && !symbol.container,
  );
  const declaring = new Set(declared.map((symbol) => symbol.rel));
  const hits = git(
    [
      'grep',
      '--untracked',
      '-l',
      '-w',
      '-F',
      '-a',
      '-e',
      name,
      '--',
      ...(inventory.roots ?? ['.']),
    ],
    [1],
  );
  const memberUse = member ? new RegExp(`\\.${member.replace(/\$/g, '\\$')}\\b`) : null;
  const importers = [];
  const mentions = [];
  let committed = 0;
  let committedSpecs = 0;
  for (const rel of hits.split('\n').filter(Boolean)) {
    if (declaring.has(rel) || !SOURCE_EXT.test(rel) || rel.includes('node_modules/')) continue;
    const text = readSource(rel) ?? '';
    const from = importedFrom(text, name);
    if (!from || (memberUse && !memberUse.test(text))) {
      mentions.push(rel);
      continue;
    }
    const owner = inventory.owners.get(rel);
    if (owner) importers.push({ rel, from, owner });
    else if (SPEC_FILE.test(rel)) committedSpecs++;
    else committed++;
  }
  return { query, declared, importers, committed, committedSpecs, mentions };
}

export function ownerLabel(symbolOrOwner, inventory) {
  const { mine, by = [] } = symbolOrOwner;
  const tags = by
    .filter((id) => id !== 'unattributed')
    .map((id) => `${id.slice(0, 8)} ${age(inventory.activity.get(id))}`);
  if (mine) return tags.length ? `[shared: mine + ${tags.join(', ')}]` : '[mine]';
  return tags.length ? `[${tags.join(', ')}]` : '[unattributed]';
}

export function parseStatus(z) {
  const entries = [];
  for (const record of z.split('\0')) {
    if (record.length < 4) continue;
    const xy = record.slice(0, 2);
    if (xy.includes('D') || xy.includes('U') || xy === 'AA') continue;
    entries.push({ rel: record.slice(3), added: xy === '??' || xy[0] === 'A' });
  }
  return entries;
}

// Changed line numbers in the new file; a deletion-only hunk marks the lines on both sides.
export function parseHunks(diff) {
  const hunks = new Map();
  let current = null;
  let previous = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ') && previous.startsWith('--- ')) {
      const target = line.slice(4).replace(/^"|"$/g, '');
      current = target === '/dev/null' ? null : target.replace(/^b\//, '');
      if (current && !hunks.has(current)) hunks.set(current, new Set());
    } else if (current && line.startsWith('@@')) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (match) {
        const start = Number(match[1]);
        const length = match[2] === undefined ? 1 : Number(match[2]);
        const lines = hunks.get(current);
        if (!length) lines.add(start).add(start + 1);
        for (let number = start; number < start + length; number++) lines.add(number);
      }
    }
    previous = line;
  }
  return hunks;
}

function readHead(rels) {
  const texts = new Map();
  if (!rels.length) return texts;
  const output = git(
    ['cat-file', '--batch'],
    [],
    `${rels.map((rel) => `HEAD:${rel}`).join('\n')}\n`,
    'buffer',
  );
  let offset = 0;
  for (const rel of rels) {
    const newline = output.indexOf(10, offset);
    if (newline < 0) break;
    const header = output.toString('utf8', offset, newline);
    offset = newline + 1;
    const size = /^[0-9a-f]+ blob (\d+)$/.exec(header)?.[1];
    if (size === undefined) continue;
    texts.set(rel, output.toString('utf8', offset, offset + Number(size)));
    offset += Number(size) + 1;
  }
  return texts;
}

function lastCommits(rels, roots) {
  const times = new Map();
  if (!rels.length) return times;
  const log = git([
    'log',
    `--since=${HISTORY_DAYS}.days.ago`,
    '--format=@%ct',
    '--name-only',
    '--no-renames',
    'HEAD',
    '--',
    ...pathspecs(rels, roots),
  ]);
  let time = 0;
  for (const line of log.split('\n')) {
    if (line.startsWith('@')) time = Number(line.slice(1)) * 1000;
    else if (line && !times.has(line)) times.set(line, time);
  }
  return times;
}

function readSessions() {
  let names;
  try {
    names = fs.readdirSync(SESSIONS_DIR);
  } catch {
    return [];
  }
  return names
    .filter(isSessionId)
    .map((id) => ({
      id,
      activity: lastActivity(sessionDir(id)),
      files: new Set(readManifest(id)),
      absent: readAbsent(id),
    }))
    .filter((session) => session.files.size);
}

function readSource(rel) {
  try {
    const file = path.join(ROOT, rel);
    if (fs.statSync(file).size > MAX_BYTES) return null;
    const text = fs.readFileSync(file, 'utf8');
    return GENERATED.test(text.split('\n', 5).join('\n')) ? null : text;
  } catch {
    return null;
  }
}

function importedFrom(text, name) {
  for (const match of text.matchAll(
    /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g,
  )) {
    if (
      match[1].split(',').some(
        (part) =>
          part
            .trim()
            .split(/\s+as\s+/)[0]
            .replace(/^type\s+/, '') === name,
      )
    )
      return match[2];
  }
  return null;
}

function pathspecs(rels, roots) {
  return rels.length > MAX_PATHSPECS ? roots : rels;
}

function git(args, okStatuses = [], input, encoding = 'utf8') {
  const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.quotePath=false', ...args], {
    cwd: ROOT,
    input,
    encoding: encoding === 'buffer' ? undefined : encoding,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 10_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (result.error) throw new Error(`git ${args[0]}: ${result.error.message}`);
  if (result.status !== 0 && !okStatuses.includes(result.status))
    throw new Error(`git ${args[0]}: ${firstLine(String(result.stderr))}`);
  return result.stdout;
}

function age(time) {
  if (!time) return '?';
  const minutes = Math.max(0, Math.round((Date.now() - time) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return minutes < 48 * 60 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
}

function firstLine(text) {
  return (
    String(text)
      .split('\n')
      .find((line) => line.trim())
      ?.trim() ?? ''
  );
}
