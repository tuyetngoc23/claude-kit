// Checks what the index holds where it differs from the working tree: the commit that follows
// `ckit stage` must stand without the changes that stay behind. Nothing is copied or written.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { blobContent, entriesOf, MAX_MERGE_BYTES } from '../lib/ledger-merge.mjs';
import { firstLine } from '../lib/project.mjs';
import { ROOT } from '../lib/root.mjs';
import { gitLiteral } from '../lib/session-queue-git.mjs';
import { detectAdapter } from './adapters/index.mjs';
import { groupByPackage, label } from './format.mjs';

const GIT_MS = 30_000;
const MAX_ABSENT = 20_000;
const SCRIPT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TYPED = /\.(ts|tsx|mts|cts)$/;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\1/g;
const ENDINGS = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
// An import written with the name of the output file stands for its TypeScript source.
const SOURCE_OF = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'], '.jsx': ['.tsx'] };

const list = (args) => {
  const answer = gitLiteral(ROOT, args, GIT_MS);
  return answer.status === 0 ? answer.out.split('\0').filter(Boolean) : null;
};

// What the index holds: `staged` (not deleted), `overlay` (the content to see in place of each
// file whose working copy differs, null for one the index lacks), `same` when there is none.
export function stagedState() {
  const changed = list(['diff', '--cached', '--name-only', '-z', '--no-renames']);
  const kept = list(['diff', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=d']);
  const behind = list(['diff', '--name-only', '-z', '--no-renames']);
  const untracked = list(['ls-files', '--others', '--exclude-standard', '-z']);
  const index = behind && entriesOf(ROOT, behind);
  if (!changed || !kept || !untracked || !index) return null;
  const overlay = new Map();
  for (const rel of behind) {
    const content = blobContent(ROOT, rel, index.get(rel)?.blob);
    const readable = content && content.length <= MAX_MERGE_BYTES && !content.includes(0);
    if (readable) overlay.set(path.join(ROOT, rel), content.toString('utf8'));
  }
  for (const rel of untracked.slice(0, MAX_ABSENT)) overlay.set(path.join(ROOT, rel), null);
  return { changed, staged: kept, overlay, absent: new Set(untracked), same: !overlay.size };
}

// One section per check and package: `{ name, status, detail, items }` with status ok, FAIL,
// skip or warn. `sections` is empty when nothing is staged.
export async function checkStaged(state = stagedState(), { withoutCompiler = null } = {}) {
  if (!state) return [{ name: 'staged', status: 'warn', detail: 'git did not answer', items: [] }];
  if (!state.staged.length) return [];
  if (state.same)
    return [
      {
        name: 'staged',
        status: 'skip',
        detail:
          'the index holds these files as the working tree has them; `ckit verify` covers that',
        items: [],
      },
    ];
  const base = loadConfig();
  const entries = state.staged.map((rel) => ({ rel, abs: path.join(ROOT, rel), current: '' }));
  const groups = [...groupByPackage(entries)];
  const sections = [];
  for (const [dir, group] of groups) {
    const scope = groups.length > 1 ? ` (${label(dir)})` : '';
    const typed = await types(dir, group, base, state.overlay, withoutCompiler);
    if (typed) sections.push({ name: `staged types${scope}`, ...typed });
    // The compiler follows imports itself; without it they are looked up in the index.
    const loose = group.filter(
      (entry) => SCRIPT.test(entry.rel) && !(typed?.ran && TYPED.test(entry.rel)),
    );
    if (loose.length) sections.push({ name: `staged imports${scope}`, ...imports(loose, state) });
  }
  return sections;
}

async function types(dir, group, base, overlay, withoutCompiler) {
  const adapter = detectAdapter(dir, base);
  const template = (rel) => adapter.name === 'angular' && rel.endsWith('.html');
  if (!group.some(({ rel }) => TYPED.test(rel) || template(rel))) return null;
  // The caller could not run the compiler and says why: a warning, and the imports are looked up.
  if (withoutCompiler)
    return { status: 'warn', detail: `not checked: ${withoutCompiler}`, items: [] };
  const config = loadConfig({ adapterDefaults: adapter.defaults(dir, base) });
  let result;
  try {
    result = await adapter.types({ entries: group, dir, config, dryRun: false, overlay });
  } catch (error) {
    return { status: 'warn', detail: `failed: ${firstLine(error.message)}`, items: [] };
  }
  if (result.skipped) return { status: 'skip', detail: result.skipped, items: [] };
  return {
    ran: true,
    status: result.errors.length ? 'FAIL' : 'ok',
    detail: `${result.mode}; ${result.files} root file(s), ${result.seconds}s`,
    items: result.errors,
  };
}

// A relative import of a staged file must find its target in the index: a file that exists
// only in the working tree is not part of the commit.
function imports(group, { overlay, absent }) {
  const tracked = new Set(list(['ls-files', '-z']) ?? []);
  const items = [];
  for (const { rel, abs } of group) {
    const content = overlay.get(abs) ?? readText(abs);
    if (!content) continue;
    for (const [, , spec] of content.matchAll(IMPORT)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      const found = candidates(target).find((file) => tracked.has(file) || absent.has(file));
      if (found && !tracked.has(found))
        items.push(`${rel} imports ${spec}: ${found} is not in the index (not staged)`);
    }
  }
  const unique = [...new Set(items)];
  return {
    status: unique.length ? 'FAIL' : 'ok',
    detail: unique.length
      ? `${unique.length} import(s) of files that the commit would not hold`
      : `${group.length} file(s)`,
    items: unique,
  };
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function candidates(target) {
  const ending = path.posix.extname(target);
  const stem = target.slice(0, target.length - ending.length);
  const sources = (SOURCE_OF[ending] ?? []).map((other) => `${stem}${other}`);
  const direct = ENDINGS.map((end) => `${target}${end}`);
  const inDir = ENDINGS.slice(1).map((end) => `${target}/index${end}`);
  return [...direct.slice(0, 1), ...sources, ...direct.slice(1), ...inDir];
}
