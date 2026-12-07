// ckit draft take <file>… [--to <dir>] | put [<file>…] [--dry-run] | status | drop [<file>…]:
// a change in several steps, made in copies and put into the working tree in one go.
import { draftCall } from '../lib/draft-call.mjs';
import { drop, put, status, take } from '../lib/draft.mjs';
import { isSessionId } from '../lib/manifest.mjs';
import { sessionIdFromEnv } from '../lib/root.mjs';

const MAX_ITEMS = 8;
const USAGE = `usage: ckit draft take <file>… [--to <dir>]
       ckit draft put [<file>…] [--dry-run]
       ckit draft status
       ckit draft drop [<file>…]

A change in several steps is made in copies outside the working tree and put into the files
in one go, so that a running server or another session never works on half of it.
  take     copy the files to drafts and note what they hold now. --to names a folder outside
           the checkout, such as the scratchpad of the session; without it the drafts lie in
           ckit's state directory. A file that does not exist yet gets a draft to write.
  put      write every changed draft into its file at once, or none of them. A file that
           changed since the take is merged; where both changed the same place nothing is
           put and the draft is rebuilt with that place marked. --dry-run only reports.
  status   the drafts of this session and what a put would do with each
  drop     give drafts up; the working tree is not touched
A change in one step, a new file and a deletion need no draft: make them directly.
`;

const TAKEN =
  'Edit the drafts, not the files, then run `ckit draft put`: all of them go into the working tree at once.';
const SETTLE =
  'Read each such draft again once and settle every marked place on top of the other change: keep what the other session did and fit your change to it, remove the marker lines, then run `ckit draft put` again. Stop and ask the user instead when the other change alters logic your work relies on, or when the result would no longer match the plan or the request.';
const ASK_USER = (rels) =>
  `${rels.join(', ')} met changes of others for the second time: do not settle ${rels.length === 1 ? 'it' : 'them'} on your own again. Tell the user what changed there and ask how to go on.`;
const NO_MERGE =
  'A file ckit cannot merge is for the user to decide: tell them that the change made in the meantime and yours cannot both be kept automatically.';
const WHY = {
  deleted: 'the file was deleted since the take',
  binary: 'it changed since the take and is a binary file, which cannot be merged',
  large: 'it changed since the take and is too large to merge',
  git: 'it changed since the take and git could not merge it',
};
const STATE = {
  put: 'changed; the file is as it was at the take',
  merged: 'changed; the file changed since the take in other places, a put merges them',
  same: 'the file holds the draft already',
  idle: 'not changed yet',
  conflict: 'changed; the file changed since the take in the same places, a put marks them',
  refuse: 'cannot be put',
};
const REFUSE = {
  base: 'ckit no longer has what the file held at the take',
  gone: 'the draft is gone',
  marked: 'the draft still holds marked places',
};

const short = (id) => id.slice(0, 8);
const whose = (ids) =>
  ids.length ? `session ${ids.map(short).join(', ')}` : 'somebody ckit has no record of';
const out = (lines) => console.log(lines.filter(Boolean).join('\n'));

function ranges(lines) {
  if (!lines?.length) return '';
  const shown = lines
    .slice(0, MAX_ITEMS)
    .map(([from, to]) => (from === to ? from : `${from}-${to}`));
  const more = lines.length > MAX_ITEMS ? `, +${lines.length - MAX_ITEMS} more` : '';
  return ` (line${lines.length === 1 && lines[0][0] === lines[0][1] ? '' : 's'} ${shown.join(', ')}${more} of the file now)`;
}

export async function run(argv) {
  const call = draftCall(argv);
  if (call.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (call.unknown || !Object.hasOwn(ACTIONS, call.action)) {
    const what = call.unknown ? `unknown option ${call.unknown}` : `unknown action ${call.action}`;
    process.stderr.write(`ckit draft: ${what}\n${USAGE}`);
    return 2;
  }
  const id = call.session ?? sessionIdFromEnv();
  if (!isSessionId(id)) {
    process.stderr.write(
      'ckit draft: no session id (CLAUDE_SESSION_ID is not set); pass --session <id>\n',
    );
    return 2;
  }
  const result = ACTIONS[call.action](id, call);
  if (!result.refused) return result.code ?? 0;
  process.stderr.write(`ckit draft: ${result.refused}\n`);
  return 1;
}

const ACTIONS = {
  take(id, { files, to }) {
    const result = take(id, files, { to });
    if (result.refused) return result;
    out([
      `ckit draft: took ${result.taken.length} file(s) of session ${short(id)}`,
      ...result.taken.map(
        ({ rel, draft, fresh }) =>
          `  ${rel} -> ${draft}${fresh ? ' (a new file: write it there)' : ''}`,
      ),
      TAKEN,
    ]);
    return {};
  },

  status(id) {
    const drafts = status(id);
    if (!drafts.length) return out([`ckit draft: session ${short(id)} holds no draft.`]) ?? {};
    out([
      `ckit draft: ${drafts.length} draft(s) of session ${short(id)}`,
      ...drafts.map(({ rel, draft, how, why, fresh }) => {
        const state = how === 'refuse' ? REFUSE[why] : how === 'conflict' && WHY[why];
        const idle = how === 'idle' && fresh ? 'a new file, not written yet' : STATE[how];
        return `  ${rel} -> ${draft}: ${state || idle}`;
      }),
    ]);
    return {};
  },

  drop(id, { files }) {
    const result = drop(id, files);
    if (result.refused) return result;
    const { dropped } = result;
    out([
      dropped.length
        ? `ckit draft: gave up ${dropped.length} draft(s): ${dropped.join(', ')}. The working tree was not touched.`
        : `ckit draft: session ${short(id)} holds no draft.`,
    ]);
    return {};
  },

  put(id, { files, dryRun }) {
    const result = put(id, { files, dryRun });
    if (result.refused) return result;
    if (result.conflicts) return clash(result);
    const { put: done, same, idle, note } = result;
    if (!done.length && !same.length) {
      const none = idle.length ? `no draft was changed (${idle.join(', ')})` : 'there is no draft';
      out([`ckit draft: nothing to put: ${none}.`]);
      return {};
    }
    const plain = done.filter(({ how }) => how === 'put').map(({ rel }) => rel);
    out([
      `ckit draft: ${dryRun ? 'would put' : 'put'} ${done.length} file(s) into the working tree at once`,
      plain.length && `  as drafted: ${plain.join(', ')}`,
      ...done
        .filter(({ how }) => how === 'merged')
        .map(
          ({ rel, by, lines }) =>
            `  merged: ${rel} changed since the take, in other places than the draft. The changes of ${whose(by)} are kept${ranges(lines)}: read the file before you build on it.`,
        ),
      same.length && `  held the draft already: ${same.join(', ')}`,
      idle.length && `  draft not changed, still taken: ${idle.join(', ')}`,
      note,
      !dryRun &&
        'The drafts of these files are gone: take a file again for its next change in several steps.',
    ]);
    return {};
  },
};

// Nothing was put: what each draft met, and what to do about it.
function clash({ conflicts, of, dryRun }) {
  const marked = conflicts.filter(({ why }) => why === 'conflict');
  const again = marked.filter(({ tries }) => tries > 1).map(({ rel }) => rel);
  const first = marked.length > again.length;
  out([
    `ckit draft: nothing ${dryRun ? 'would be' : 'was'} put. ${conflicts.length} of ${of} file(s) changed since the take where the draft changes ${of === 1 ? 'it' : 'them'} too:`,
    ...conflicts.map(({ rel, why, places, by, draft }) =>
      why === 'conflict'
        ? `  ${rel}: ${places} place(s), changed by ${whose(by)}. ${dryRun ? 'A put rebuilds the draft:' : 'The draft now holds'} the file as it is with the rest of your changes applied, and each such place marked with both versions ("<<<<<<< the file now" to ">>>>>>> your draft"). Your draft as it was: ${draft}.mine`
        : `  ${rel}: ${WHY[why]}. The draft is as it was: ${draft}`,
    ),
    first && SETTLE,
    again.length && ASK_USER(again),
    marked.length < conflicts.length && NO_MERGE,
  ]);
  return { code: 1 };
}
