// How `ckit draft` reads its words, and which files a session holds as drafts. The session queue
// loads this for every shell line, so it reads one small file and nothing else.
import fs from 'node:fs';
import path from 'node:path';
import { SESSIONS_DIR } from './root.mjs';

// Reads too much on purpose: a line that only names the command claims the files as well.
export const DRAFT_PUT = /\bckit["']?\s+draft\s+put\b/;

const FLAGS = { '--dry-run': 'dryRun', '--help': 'help', '-h': 'help' };
const VALUES = { '--to': 'to', '--session': 'session' };

// `words` are plain strings: the command needs no consent, so the session guard never reads it.
export function draftCall(words) {
  const call = { action: null, files: [], to: null, session: null, unknown: null };
  let literal = false;
  for (let i = 0; i < words.length; i++) {
    const text = words[i];
    if (literal || !text.startsWith('-')) {
      if (call.action === null) call.action = text;
      else call.files.push(text);
    } else if (text === '--') literal = true;
    else if (Object.hasOwn(VALUES, text)) call[VALUES[text]] = words[++i] ?? '';
    else if (Object.hasOwn(FLAGS, text)) call[FLAGS[text]] = true;
    else call.unknown ??= text;
  }
  return { ...call, action: call.action ?? 'status' };
}

export const draftDir = (id) => path.join(SESSIONS_DIR, id, 'draft');

// `{ v, n, files }`: `files` maps a path from the root to `{ draft, base, tries, at }`, where
// `base` names the copy of what the file held at the take (null: there was no file).
export function readDrafts(id) {
  try {
    const found = JSON.parse(fs.readFileSync(path.join(draftDir(id), 'index.json'), 'utf8'));
    if (found?.v === 1 && found.files && typeof found.files === 'object') return found;
  } catch {
    // no drafts yet, or a file nobody can read: the same as none
  }
  return { v: 1, n: 0, files: {} };
}

export const draftFiles = (id) => (id ? Object.keys(readDrafts(id).files) : []);
