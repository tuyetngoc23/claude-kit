// Whether the user's own message asked for a git operation. The session guard lets a git write
// run without its prompt only in a turn that such a message started.
import fs from 'node:fs';
import path from 'node:path';
import { isSessionId } from './manifest.mjs';
import { OWN_SESSIONS_DIR } from './root.mjs';
import { lastPromptId, planStart, promptTrail } from './transcript.mjs';

const FILE = 'git-request.json';
const MAX_AGE_MS = 12 * 3_600_000;
const MAX_WORDS = 8;
const NONE = { requested: false, words: [] };
const REACH = 3;
const LETTER = '[\\p{L}\\p{N}_]';
// No `checkout` and no `fetch`: shops have checkout pages and web code fetches all day.
const STEMS = [
  'git',
  'commit(?:s|ted|ting)?',
  'push(?:es|ed|ing)?',
  'pull(?:s|ed|ing)?',
  'merg(?:e|es|ed|ing)',
  'rebas(?:e|es|ed|ing)',
  'stash(?:es|ed|ing)?',
  'cherry-?pick(?:s|ed|ing)?',
  'branch(?:es)?',
  'amend(?:s|ed|ing)?',
  'squash(?:es|ed|ing)?',
  'prs?',
  'mrs?',
  'đẩy',
  'nhánh',
];
const NEGATIONS = new Set([
  'not',
  'never',
  'no',
  'without',
  'cannot',
  'dont',
  'avoid',
  'skip',
  'đừng',
  'không',
  'ko',
  'chưa',
  'khoan',
  'khỏi',
  'chớ',
  'cấm',
]);
// A message that starts with a tag was written by a program: a task notification, a reminder.
const MACHINE_MADE = /^\s*<[a-z][\w-]*(\s[^>]*)?>/i;
const CLAUSE_END = /[.!?;,:)]$/;
const EDGES = /^[`'"“”([{<*_]+|[`'"“”)\]}>*_.,;:!?]+$/gu;
const patterns = new Map();

// `words`: what the message asks for; `negated`: what it only names to rule out ("don't push").
export function asksForGit(prompt, extraWords = []) {
  const text = typeof prompt === 'string' ? normalize(prompt) : '';
  if (MACHINE_MADE.test(text)) return { words: [], negated: [], machine: true };
  const pattern = wordPattern(extraWords);
  const words = new Set();
  const negated = new Set();
  for (const line of text.split(/\n+/)) {
    const tokens = line.match(/\S+/gu) ?? [];
    tokens.forEach((token, at) => {
      const bare = token.replace(EDGES, '');
      if (isPathLike(bare)) return;
      for (const [word] of bare.matchAll(pattern))
        (isNegated(tokens, at) ? negated : words).add(word);
    });
  }
  return {
    words: [...words],
    negated: [...negated].filter((word) => !words.has(word)),
    machine: false,
  };
}

// Records the verdict on one message of the user; a message a program wrote changes nothing.
// A message that carries the prompt id of the mark came while Claude worked: it adds to it.
export function noteRequest(
  sessionId,
  prompt,
  { extraWords = [], now = Date.now(), promptId = null } = {},
) {
  if (!isSessionId(sessionId)) return null;
  const asked = asksForGit(prompt, extraWords);
  if (asked.machine) return asked;
  const id = idOf(promptId);
  const old = readMark(sessionId);
  const sameTurn = Boolean(old) && ownerOf(old) === id;
  const turn = id ? { promptId: id } : sameTurn ? { inherited: true } : {};
  write(sessionId, { ...joined(sameTurn ? held(old, now) : NONE, asked), at: now, ...turn }, true);
  return asked;
}

// The turn is over: what it was asked for does not carry into the next one. The mark keeps the
// id of that turn, so that a later call under it does not take the request from the transcript.
export function clearRequest(sessionId, now = Date.now(), promptId = null) {
  if (!isSessionId(sessionId)) return;
  const id = idOf(promptId) ?? idOf(readMark(sessionId)?.promptId);
  write(sessionId, { requested: false, words: [], at: now, ...(id && { promptId: id }) }, false);
}

// A session that follows a clear may open with an approved plan, which Claude Code sends by
// itself and no prompt hook sees. `settleTurn` finds out once the transcript tells.
export function noteCleared(sessionId, now = Date.now()) {
  if (isSessionId(sessionId))
    write(sessionId, { requested: false, words: [], at: now, from: 'clear' }, true);
}

// Brings the mark up to the turn a tool call belongs to, from the transcript: no prompt hook
// runs under the new id of a message typed while Claude works, nor for an approved plan.
export function settleTurn(
  sessionId,
  { promptId = null, transcriptPath = null, extraWords = [], now = Date.now(), deep = true } = {},
) {
  if (!isSessionId(sessionId) || typeof transcriptPath !== 'string' || !transcriptPath) return;
  let mark = readMark(sessionId);
  if (mark?.from === 'clear') mark = afterClear(sessionId, { transcriptPath, extraWords, now });
  if (mark) follow(sessionId, mark, idOf(promptId), { transcriptPath, extraWords, now, deep });
}

// `known` is false while no message of this session was seen: its hooks predate this check.
// A request counts in the turn of its own message only: a turn a program starts has another id.
export function readRequest(
  sessionId,
  { now = Date.now(), promptId = null, transcriptPath = null, extraWords = [] } = {},
) {
  const none = { requested: false, words: [], known: false };
  if (!isSessionId(sessionId)) return none;
  try {
    settleTurn(sessionId, { promptId, transcriptPath, extraWords, now });
  } catch {
    // A transcript that cannot be read leaves the mark as the prompt hook wrote it.
  }
  const mark = readMark(sessionId);
  if (mark === undefined) return none;
  if (mark === null) return { ...none, known: true };
  const owner = ownerOf(mark);
  const sameTurn = owner === undefined || owner === idOf(promptId);
  const requested = held(mark, now).requested && sameTurn;
  return { requested, words: listOf(mark.words), known: true };
}

// Returns the mark as it stands afterwards, or null while the first prompt is not written yet.
function afterClear(sessionId, { transcriptPath, extraWords, now }) {
  const start = planStart(transcriptPath);
  if (start === undefined) return null;
  const words = start ? inheritedWords(start.from, { transcriptPath, extraWords, now }) : null;
  const mark = words
    ? { requested: true, words, at: now, inherited: true }
    : { requested: false, words: [], at: now };
  write(sessionId, mark, false);
  return mark;
}

// The request of the cleared session carries over only from the turn that session stopped in:
// that is the turn in which the user approved the plan.
function inheritedWords(from, { transcriptPath, extraWords, now }) {
  const old = isSessionId(from) ? readMark(from) : null;
  if (!old || old.from) return null;
  const file = path.join(path.dirname(transcriptPath), `${from}.jsonl`);
  const last = lastPromptId(file);
  if (last !== undefined && ownerOf(old) === last) return wordsOf(held(old, now));
  // That turn went on under an id the mark never saw. The approval left an interrupt as the
  // last record, which did not end the request.
  const trail = last ? promptTrail(file, last) : null;
  if (!trail) return null;
  const before = trail.at(-1).kind === 'interrupt' ? trail.slice(0, -1) : trail;
  return wordsOf(fold(before, old, extraWords, now));
}

const wordsOf = (state) => (state.requested ? state.words : null);

// The turn has an id the mark does not carry yet: what its prompt and the records before it
// say is written under the new id, so that the transcript is read once per turn.
function follow(sessionId, mark, id, { transcriptPath, extraWords, now, deep }) {
  if (!id || mark.promptId === id) return;
  const trail = promptTrail(transcriptPath, id, { deep });
  if (trail === undefined || (trail === null && !deep)) return;
  const state = trail ? fold(trail, mark, extraWords, now) : NONE;
  write(sessionId, { ...state, at: now, promptId: id }, false);
}

// What the turn is asked for after the records of `trail`, in their order. An interrupt and a
// prompt of a program end a request; only a message typed into a running turn adds to one.
function fold(trail, mark, extraWords, now) {
  const owner = ownerOf(mark);
  let state = NONE;
  for (const row of trail) {
    if (row.kind === 'interrupt') state = NONE;
    else if (row.kind !== 'other' && row.id === owner) state = held(mark, now);
    else if (row.kind === 'prompt' && row.by !== 'human') state = NONE;
    else if (row.kind === 'prompt')
      state = joined(row.queued ? state : NONE, asksForGit(row.text, extraWords));
  }
  return state;
}

// Later words of the same turn add up; a message that rules git out takes the request back.
function joined(before, asked) {
  const kept = before.requested && asked.negated.length === 0;
  const words = [...new Set([...(kept ? before.words : []), ...asked.words])];
  return { requested: kept || asked.words.length > 0, words: words.slice(0, MAX_WORDS) };
}

// What a mark still asks for: a request older than half a day no longer counts.
const held = (mark, now) =>
  mark?.requested === true && typeof mark.at === 'number' && now - mark.at <= MAX_AGE_MS
    ? { requested: true, words: listOf(mark.words) }
    : NONE;

// The turn a mark belongs to: its prompt id, null for the turn of an approved plan, which has
// none, and undefined when the mark names no turn.
const ownerOf = (mark) =>
  typeof mark.promptId === 'string' ? mark.promptId : mark.inherited === true ? null : undefined;

const idOf = (promptId) => (typeof promptId === 'string' && promptId ? promptId : null);
const listOf = (words) =>
  Array.isArray(words) ? words.filter((word) => typeof word === 'string') : [];
// The mark belongs to the session: a call judged for another clone reads the same one.
const markerFile = (sessionId) => path.join(OWN_SESSIONS_DIR, sessionId, FILE);

// Undefined without a mark, null for one that cannot be read. A mark is written in place, so
// a reader can catch it empty or half written: it looks once more.
function readMark(sessionId) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let text;
    try {
      text = fs.readFileSync(markerFile(sessionId), 'utf8');
    } catch {
      return undefined;
    }
    try {
      const mark = JSON.parse(text);
      if (mark && typeof mark === 'object') return mark;
    } catch {
      continue;
    }
  }
  return null;
}

// Written in place: a rename would touch the directory, whose time tells when the session last
// changed a file.
function write(sessionId, data, create) {
  const file = markerFile(sessionId);
  if (!create && !fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data)}\n`);
}

const normalize = (text) => text.normalize('NFC').toLowerCase().replace(/[’‘]/g, "'");

function wordPattern(extraWords) {
  const extra = (Array.isArray(extraWords) ? extraWords : [])
    .filter((word) => typeof word === 'string')
    .map((word) => normalize(word.trim()))
    .filter((word) => word && !/\s/.test(word));
  const id = extra.join('\n');
  if (!patterns.has(id)) {
    const escaped = extra.map((word) => word.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'));
    patterns.set(
      id,
      new RegExp(`(?<!${LETTER})(?:${[...STEMS, ...escaped].join('|')})(?!${LETTER})`, 'gu'),
    );
  }
  return patterns.get(id);
}

// A file name, a dotted key or a path names a thing, it does not ask for an operation.
const isPathLike = (token) =>
  /[\p{L}\p{N}_]\.[\p{L}\p{N}_]/u.test(token) ||
  /^(\.{1,2}\/|~\/|\.\p{L})/u.test(token) ||
  /^\/[^/]+\//.test(token);

// A negation among the few words before, inside the same clause.
function isNegated(tokens, at) {
  for (let k = at - 1; k >= Math.max(0, at - REACH); k--) {
    if (CLAUSE_END.test(tokens[k])) return false;
    const word = tokens[k].replace(EDGES, '');
    if (NEGATIONS.has(word.replace(/'/g, '')) || word.endsWith("n't")) return true;
  }
  return false;
}
