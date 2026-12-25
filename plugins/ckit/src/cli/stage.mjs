// ckit stage [<file>…] [--dry-run] [--no-check] [--with-staged] [--session <id>] | --check:
// stages what this session changed and nothing of another session; exit 1 when that failed.
import { spawnSync } from 'node:child_process';
import { isSessionId } from '../lib/manifest.mjs';
import { ROOT, sessionIdFromEnv } from '../lib/root.mjs';
import { stageCall } from '../lib/stage-call.mjs';
import { describe, stage } from '../lib/stage.mjs';
import { rerunUnderGuard } from './rerun.mjs';

const MAX_ITEMS = 8;
const SHOWN = 12;
const HEAVY = /\.(ts|tsx|mts|cts|html)$/;
const USAGE = `usage: ckit stage [<file>…] [--dry-run] [--no-check] [--with-staged] [--session <id>]
       ckit stage --check

Puts into the index what this session changed: its own files as a whole, and of a file that
another session changed too only this session's part. The working tree stays as it is.
  <file>…         only these files or directories
  --dry-run       show what would be staged
  --no-check      skip the check of the staged files
  --with-staged   accept what is staged already and was not staged by this session
  --check         only check what the index holds now
Commit with \`git commit -m "…"\` and no file names; undo with \`git restore --staged -- <files>\`.
`;

const NEXT =
  'next: git commit -m "…"   (no file names and no -a: either takes whole files)\nundo: git restore --staged -- <files>';
const UNSOUND =
  'The commit would not stand without changes that stay behind. Do not commit yet: change your files so that they need nothing unstaged, then run `ckit stage` again, or tell the user what is missing.\nundo: git restore --staged -- <files>';
// A file of somebody else below a directory that was named is left out by design.
const NOT_MINE = ['theirs', 'unrecorded'];
const unexpected = ({ why, named }) => named || !NOT_MINE.includes(why);
const short = (id) => id.slice(0, 8);
const some = (items) =>
  items.length > SHOWN
    ? `${items.slice(0, SHOWN).join(', ')}, +${items.length - SHOWN} more`
    : items.join(', ');

export async function run(argv) {
  const call = stageCall(argv.map((text) => ({ text })));
  if (call.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (call.unknown) {
    process.stderr.write(`ckit stage: unknown option ${call.unknown}\n${USAGE}`);
    return 2;
  }
  if (call.check) return (await check(argv, call.session ?? sessionIdFromEnv())) ? 0 : 1;
  const id = call.session ?? sessionIdFromEnv();
  if (!isSessionId(id)) {
    process.stderr.write(
      'ckit stage: no session id (CLAUDE_SESSION_ID is not set); pass --session <id>\n',
    );
    return 2;
  }
  const result = stage(id, { files: call.files, dryRun: call.dryRun, withStaged: call.withStaged });
  if (result.refused) {
    process.stderr.write(`ckit stage: ${result.refused}\n`);
    return 1;
  }
  const staged = [...result.whole, ...result.part].map((entry) => entry.rel);
  console.log(report(id, result, call).join('\n'));
  let sound = true;
  if (staged.length && !call.dryRun) {
    spawnSync('git', ['-C', ROOT, 'diff', '--cached', '--stat'], { stdio: 'inherit' });
    if (!call.noCheck) sound = await check(['--check'], id, staged);
    console.log(sound ? NEXT : UNSOUND);
  }
  return result.left.some(unexpected) || !sound ? 1 : 0;
}

function report(id, { whole, part, left, none, stray, dryRun }, call) {
  const staged = whole.length + part.length;
  const verb = dryRun ? 'would stage' : 'staged';
  const unrecorded = stray.length
    ? [
        `  not recorded for any session: ${stray.length} changed file(s), as after a script or a change by hand: ${some(stray)}. \`git add <files>\` stages those that belong to this work.`,
      ]
    : [];
  if (!staged && !left.length)
    return [
      `ckit stage: nothing to stage: ${call.files.length ? 'these files hold' : `session ${short(id)} has`} no uncommitted change of its own.`,
      ...unrecorded,
    ];
  const lines = [`ckit stage: ${verb} ${staged} file(s) of session ${short(id)}`];
  if (whole.length) lines.push(`  whole file: ${some(whole.map((entry) => entry.rel))}`);
  for (const { rel, also } of whole.filter((entry) => entry.also.length).slice(0, MAX_ITEMS))
    lines.push(
      `  note: ${rel} is also recorded by session ${also.map(short).join(', ')}, and ckit has no record of who changed what there: look at \`git diff --cached -- ${rel}\``,
    );
  for (const { rel, others } of part.slice(0, MAX_ITEMS))
    lines.push(
      `  this session's part only: ${rel} (the part of session ${others.map(short).join(', ')} stays unstaged)`,
    );
  if (part.length > MAX_ITEMS) lines.push(`  ... and ${part.length - MAX_ITEMS} more in part`);
  if (call.files.length && none.length)
    lines.push(`  nothing of this session left in: ${some(none)}`);
  for (const { rel, why, others } of left.slice(0, MAX_ITEMS))
    lines.push(`  left out: ${rel}: ${describe(why, others)}`);
  if (left.length > MAX_ITEMS) lines.push(`  ... and ${left.length - MAX_ITEMS} more left out`);
  if (left.some(({ why }) => !NOT_MINE.includes(why)))
    lines.push(
      '  A file left out can be committed after the other session has committed its part (run `ckit stage` again then), or the user commits the changes of both sessions together.',
    );
  return [...lines, ...unrecorded];
}

// The compiler runs under the memory guard; without TypeScript files the check is a few reads.
async function check(argv, sessionId, staged = null) {
  const { checkStaged, stagedState } = await import('../verify/staged.mjs');
  let state = stagedState();
  const heavy = state && !state.same && (staged ?? state.staged).some((rel) => HEAVY.test(rel));
  let withoutCompiler = null;
  if (heavy) {
    const guarded = rerunUnderGuard('stage', argv, { label: 'typecheck', sessionId });
    // 0 and 1 are the answer of the check, which printed its sections inside the scope.
    if (guarded === 0 || guarded === 1) return guarded === 0;
    // With any other code the compiler never came to an end: the rest is checked without it,
    // on the index as it is now, because the guard may have waited for minutes.
    if (guarded !== null) {
      withoutCompiler = await uncompiled(guarded);
      state = stagedState();
    }
  }
  const sections = await checkStaged(state, { withoutCompiler });
  if (!sections.length) console.log('[skip] staged: nothing is staged');
  // What the commit will ask the user about is said here, while it is still easy to take out.
  const { stagedLeaks } = await import('../lib/leak-scan.mjs');
  const leaks = stagedLeaks(ROOT);
  if (leaks) sections.push(leaks);
  for (const { name, status, detail, items } of sections) {
    console.log(`[${status}] ${name}${detail ? `: ${detail}` : ''}`);
    for (const item of items.slice(0, MAX_ITEMS)) console.log(`  ${item}`);
    if (items.length > MAX_ITEMS) console.log(`  ... and ${items.length - MAX_ITEMS} more`);
  }
  return !sections.some((section) => section.status === 'FAIL');
}

// Exit 75 is the guard's own: it found no room for the job, or stopped it to spare the machine.
async function uncompiled(code) {
  const { EX_TEMPFAIL } = await import('./guard-ending.mjs');
  return code === EX_TEMPFAIL
    ? 'the memory guard had no room for the compiler, as its lines above say; `ckit stage --check` checks again once `ckit guard status` shows room'
    : `the run of the compiler ended early with exit ${code}, as the lines above say`;
}
