// The uncommitted files of other sessions in this checkout, for the cross-check of `ckit verify`:
// a change here that breaks work there is to be seen before either of them is committed.
import path from 'node:path';
import { dirtyAmong } from '../lib/ledger-merge.mjs';
import { stillHolds } from '../lib/ledger.mjs';
import { isSessionId, readManifest } from '../lib/manifest.mjs';
import { activeOthers } from '../lib/overlap.mjs';
import { IN_GIT, ROOT } from '../lib/root.mjs';

const MAX_FILES = 200;
const NONE = Object.freeze({ files: [], of: () => null });
const FILE_OF = /^(.+?):\d+:\d+ /;

// `files` are absolute paths. `of(rel)` says whose a file is: `{ label, open }`, where `open`
// means that session is in a turn right now. Nothing when no other session has such files.
export async function othersWork(sessionId) {
  if (!IN_GIT || !isSessionId(sessionId)) return NONE;
  const listed = new Map();
  for (const id of activeOthers(sessionId))
    for (const rel of readManifest(id)) listed.set(rel, [...(listed.get(rel) ?? []), id]);
  if (!listed.size) return NONE;
  const dirty = dirtyAmong(ROOT, [...listed.keys()]);
  const owners = new Map();
  for (const [rel, ids] of listed) {
    if (owners.size >= MAX_FILES) break;
    const holding = dirty?.has(rel) ? ownersOf(rel, ids) : [];
    if (holding.length) owners.set(rel, holding);
  }
  if (!owners.size) return NONE;
  const sessions = await describe(new Set([...owners.values()].flat()));
  return {
    files: [...owners.keys()].map((rel) => path.join(ROOT, rel)),
    // A file of several sessions is half done while one of them is in a turn.
    of(rel) {
      const all = (owners.get(rel) ?? []).map((id) => sessions.get(id)).filter(Boolean);
      if (!all.length) return null;
      const label = all.map((one) => one.label).join(' and ');
      return { label, open: all.some((one) => one.open) };
    },
  };
}

// A record stays for hours after its changes were committed. Where a ledger says who still has
// changes in the file, it decides; when none of `ids` has, the file is not their work.
function ownersOf(rel, ids) {
  try {
    return ids.filter((id) => stillHolds(rel, [id]) !== false);
  } catch {
    return ids.slice(0, 1);
  }
}

// The queue knows a session's name and whether its turn is open; without it the id has to do.
async function describe(ids) {
  const plain = (id) => [id, { label: `session ${id.slice(0, 8)}`, open: false }];
  const found = new Map([...ids].map(plain));
  try {
    const queue = await import('../lib/session-queue.mjs');
    const tickets = queue.readQueue();
    for (const id of ids) {
      const ticket = tickets.find(({ data }) => data.sessions?.includes(id));
      if (!ticket) continue;
      const turn = queue.turnOf(ticket);
      found.set(id, { label: queue.labelOf(ticket, turn.status), open: turn.state === 'open' });
    }
  } catch {
    return found;
  }
  return found;
}

// Sorts what a type-check found in files of other sessions. `again(overlay)` runs it once more
// with this session's files as they were before: an error that is gone then comes from here.
export async function crossCheck({ errors, checked, entries, others, again }) {
  if (!errors.length)
    return [
      {
        status: 'ok',
        detail: `${checked} uncommitted file(s) of other sessions type-check with your changes`,
        items: [],
      },
    ];
  const whose = (error) => others.of(FILE_OF.exec(error)?.[1] ?? '');
  const tagged = (error) => {
    const owner = whose(error);
    return owner ? `${error}  (${owner.label}${owner.open ? ', still at work' : ''})` : error;
  };
  let without = null;
  try {
    const before = new Map(entries.map((entry) => [entry.abs, entry.base]));
    const second = await again(before);
    without = second.skipped ? null : new Set(second.also ?? []);
  } catch {
    without = null;
  }
  // While the other session is in a turn its files are half done: nothing there is certain.
  const caused = errors.filter((error) => without && !without.has(error) && !whose(error)?.open);
  const rest = errors.filter((error) => !caused.includes(error));
  const sections = [];
  if (caused.length)
    sections.push({
      status: 'FAIL',
      detail: `${caused.length} error(s) in files of other sessions come from your changes: they are gone when your changes are taken back. Keep what those files rely on, or tell the user what the other session has to change.`,
      items: caused.map(tagged),
    });
  if (rest.length)
    sections.push({
      status: 'warn',
      detail: without
        ? `${rest.length} error(s) in files of other sessions that your changes do not explain, or whose session is still at work: not yours to fix, but a commit of both would not build`
        : `${rest.length} error(s) in files of other sessions; whether your changes cause them could not be told`,
      items: rest.map(tagged),
    });
  return sections;
}
