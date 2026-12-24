// Reads a patch as git prints it and reports the added lines that look like a secret or like
// personal data. Only added lines count: what a change removes or leaves alone is not its doing.
import { fileKind, personalKinds, secretKinds } from './leak-patterns.mjs';

export const MAX_BYTES = 4 * 1024 * 1024;
const SHOWN = 8;
const CLOCK_EVERY = 512;
// `git log` prints this line before each commit; no line of a patch starts with that byte.
const MARK = '\u0001';
export const COMMIT_FORMAT = '--format=%x01%H%x00%an%x00%ae';
const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)/;
const SAME_NAME = /^diff --git a\/(.+) b\/\1$/;

// `personal`: also report personal data. `login`, `words`: patterns of leak-patterns.mjs.
// `until`: the time to stop at. A scan that stops early says so with `truncated`.
function scanner({
  personal = false,
  login = null,
  words = null,
  maxBytes = MAX_BYTES,
  until = Infinity,
  clock = Date.now,
} = {}) {
  const found = new Map();
  const state = { truncated: false, bytes: 0, lines: 0 };
  const add = (file, line, kind, klass, commit) => {
    const key = [commit?.sha ?? '', file, line, kind].join('\0');
    if (!found.has(key)) found.set(key, { file, line, kind, klass, commit });
  };
  return {
    state,
    name(file, commit) {
      const kind = fileKind(file);
      if (kind) add(file, 0, kind, 'secret', commit);
    },
    // False once the scan has to stop: too much text, or out of time.
    line(file, number, text, commit) {
      if (state.truncated) return false;
      state.bytes += text.length + 1;
      state.lines += 1;
      if (state.bytes > maxBytes || (state.lines % CLOCK_EVERY === 0 && clock() > until)) {
        state.truncated = true;
        return false;
      }
      const lower = text.toLowerCase();
      for (const kind of secretKinds(text, lower, file)) add(file, number, kind, 'secret', commit);
      if (personal)
        for (const kind of personalKinds(text, lower, { login, words }))
          add(file, number, kind, 'personal', commit);
      return true;
    },
    result: () => ({ findings: [...found.values()], truncated: state.truncated }),
  };
}

// The findings in the added lines of a unified diff, of `git diff` or of `git log -p` with
// COMMIT_FORMAT. A file counts by its name only where the change creates or renames it.
export function scanPatch(text, options = {}) {
  const scan = scanner(options);
  let file = null;
  let fresh = false;
  let commit = null;
  let line = 0;
  let inHunk = false;
  const named = () => {
    if (file && fresh) scan.name(file, commit);
    fresh = false;
  };
  for (let at = 0; at <= text.length;) {
    const end = text.indexOf('\n', at);
    const row = end < 0 ? text.slice(at) : text.slice(at, end);
    at = end < 0 ? text.length + 1 : end + 1;
    if (row.startsWith(MARK)) {
      named();
      const [sha, name, email] = row.slice(1).split('\0');
      commit = { sha, name: name ?? '', email: email ?? '' };
      file = null;
      inHunk = false;
    } else if (row.startsWith('diff --git ')) {
      // A rename without a change has no hunk: its new name is looked at when the next file starts.
      named();
      file = SAME_NAME.exec(row)?.[1] ?? null;
      inHunk = false;
    } else if (inHunk && '+- \\'.includes(row[0] ?? 'x')) {
      if (row[0] === '+' && !scan.line(file ?? '', line, row.slice(1), commit)) break;
      if (row[0] === '+' || row[0] === ' ') line += 1;
    } else if (row.startsWith('@@')) {
      const start = HUNK.exec(row);
      line = start ? Number(start[1]) : 0;
      inHunk = Boolean(start);
      named();
    } else {
      inHunk = false;
      if (row.startsWith('new file mode')) fresh = true;
      else if (row.startsWith('deleted file mode')) file = null;
      else if (row.startsWith('rename to ') || row.startsWith('copy to ')) {
        file = row.slice(row.indexOf(' to ') + 4);
        fresh = true;
      } else if (row.startsWith('+++ b/')) file = row.slice(6).replace(/\t$/, '');
      else if (row.startsWith('Binary files ') || row.startsWith('similarity index 100%')) named();
    }
  }
  named();
  return scan.result();
}

// The findings in a text that is new as a whole: a file nothing tracks yet, or a commit message.
export function scanText(name, text, options = {}) {
  const scan = scanner(options);
  if (options.asFile) scan.name(name, null);
  const rows = text.split('\n');
  for (let index = 0; index < rows.length; index++)
    if (!scan.line(name, index + 1, rows[index], null)) break;
  return scan.result();
}

const place = (finding) => `${finding.file}${finding.line ? `:${finding.line}` : ''}`;

// The findings both lists hold: a line that is new against each side of a merge.
export function inBoth(first, second) {
  const keys = new Set(second.map((finding) => `${place(finding)}\0${finding.kind}`));
  return first.filter((finding) => keys.has(`${place(finding)}\0${finding.kind}`));
}

// One line per finding: where and what kind, never the text itself. A commit is named by its
// short id and its author, so that the reader can tell whose it is.
export function describe(findings, { max = SHOWN } = {}) {
  const rows = findings.slice(0, max).map((finding) => {
    const { commit } = finding;
    const from = commit ? `${commit.sha.slice(0, 7)} (${commit.name || 'unknown author'})  ` : '';
    return `  ${from}${place(finding)}  ${finding.kind}`;
  });
  if (findings.length > max) rows.push(`  and ${findings.length - max} more`);
  return rows;
}
