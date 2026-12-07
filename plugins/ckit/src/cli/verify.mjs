// Usage: ckit verify [session-id] [--tests] [--build] [--files <paths...>] [--baseline head] [--dry-run]
// Checks only what this session changed; exits 1 when any finding was introduced by it.
import { loadConfig } from '../lib/config.mjs';
import { firstLine } from '../lib/project.mjs';
import { ROOT, sessionIdFromEnv } from '../lib/root.mjs';
import { detectAdapter } from '../verify/adapters/index.mjs';
import { collectChanges } from '../verify/changes.mjs';
import { checkComments } from '../verify/comments.mjs';
import { checkFormat, groupByPackage, label } from '../verify/format.mjs';
import { checkI18n } from '../verify/i18n.mjs';
import { checkLint } from '../verify/lint.mjs';
import { crossCheck, othersWork } from '../verify/others.mjs';
import { checkSize } from '../verify/size.mjs';
import { rerunUnderGuard } from './rerun.mjs';

const MAX_ITEMS = 8;
const USAGE =
  'usage: ckit verify [session-id] [--tests] [--build] [--files <paths...>] [--baseline head] [--dry-run]\n';

export async function run(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const base = loadConfig();
  // The compiler, test runner and build run under the memory guard so they cannot exhaust the machine.
  if (!options.dryRun) {
    const guarded = rerunUnderGuard('verify', argv, {
      label: options.build ? 'verify-build' : options.tests ? 'verify-tests' : 'typecheck',
      sessionId: options.sessionId,
      config: base,
    });
    if (guarded !== null) return guarded;
  }
  const { entries, recorded } = collectChanges(options);
  if (!entries.length) {
    console.log(
      recorded || options.files.length
        ? 'verify-changes: the recorded files have no content changes.'
        : 'verify-changes: nothing recorded for this session. If you edited files, rerun with --files <paths>; the hook may not be running (check /hooks and that node is on PATH).',
    );
    return 0;
  }
  const report = new Report();
  const described = entries.map((entry) =>
    entry.status === 'modified' ? entry.rel : `${entry.rel} (${entry.status})`,
  );
  report.line(`verify-changes: ${entries.length} changed file(s): ${truncate(described, 6)}`);
  const fromHead = entries.filter((entry) => entry.fromHead).length;
  if (fromHead)
    report.line(
      `  note: ${fromHead} file(s) compared with HEAD (no session baseline); findings may include other uncommitted work`,
    );
  if (options.dryRun)
    report.line('  dry run: nothing is executed; commands are listed per package');

  const groups = [...groupByPackage(entries)].map(([dir, group]) => {
    const adapter = detectAdapter(dir, base);
    const config = loadConfig({ adapterDefaults: adapter.defaults(dir, base) });
    return { dir, group, adapter, config, tag: label(dir) };
  });
  const multi = groups.length > 1;
  for (const pkg of groups) {
    if (multi || options.dryRun) report.line(`package ${pkg.tag}: adapter ${pkg.adapter.name}`);
    await cheapChecks(pkg, report, options, multi);
  }
  // Same config `ckit reuse` reads: the root's adapter defaults under the user's layers.
  const rootConfig = loadConfig({
    adapterDefaults: detectAdapter(ROOT, base).defaults(ROOT, base),
  });
  report.section('reuse', ...(await reuseSection(options, entries, rootConfig)));
  // The uncommitted files of other sessions are type-checked along: an extra, never a reason to stop.
  const others = options.dryRun ? null : await othersWork(options.sessionId).catch(() => null);
  options.also = others?.files.length ? others : null;
  for (const pkg of groups) {
    const scope = multi ? ` (${pkg.tag})` : '';
    await adapterSection(`types${scope}`, pkg, 'types', options, report, true);
    if (!options.tests)
      report.section(`tests${scope}`, 'skip', 'rerun with --tests after changing logic or tests');
    else await adapterSection(`tests${scope}`, pkg, 'tests', options, report, false);
    if (!options.build)
      report.section(
        `build${scope}`,
        'skip',
        'rerun with --build after changing templates, routes, providers or config',
      );
    else await adapterSection(`build${scope}`, pkg, 'build', options, report, false);
  }
  console.log(report.lines.join('\n'));
  return report.failed ? 1 : 0;
}

async function cheapChecks({ group, config, tag }, report, options, multi) {
  const scope = multi ? ` (${tag})` : '';
  const comments = checkComments(group, config.comments);
  report.section(
    `comments${scope}`,
    comments.issues.length ? 'FAIL' : comments.skipped.length ? 'skip' : 'ok',
    comments.issues.length
      ? `${comments.issues.length} issue(s)`
      : comments.skipped.length
        ? `script comments not checked (could not be tokenized): ${truncate(comments.skipped, 3)}`
        : '',
    comments.issues,
  );
  const size = checkSize(group, {
    limit: config.size.limit,
    include: config.size.include ?? config.src.include,
    exclude: config.size.exclude ?? config.src.exclude,
  });
  report.section(
    `size${scope}`,
    size.failures.length ? 'FAIL' : 'ok',
    size.failures.length
      ? `${size.failures.length} file(s) over ${config.size.limit} lines`
      : size.preExisting.length
        ? `pre-existing, split only as a planned step: ${truncate(size.preExisting, 4)}`
        : '',
    size.failures,
  );
  const format = await checkFormat(group, {
    enabled: config.prettier.enabled,
    dryRun: options.dryRun,
  });
  if (format.skipped) report.section(`prettier${scope}`, 'skip', format.skipped);
  else if (options.dryRun) report.section(`prettier${scope}`, 'dry-run', format.tools.join('; '));
  else {
    const problems = [...format.introduced, ...format.errors];
    const notes = [];
    if (format.preExisting.length)
      notes.push(`pre-existing issues, leave them: ${truncate(format.preExisting, 4)}`);
    if (format.skips.length) notes.push(`skipped: ${format.skips.join('; ')}`);
    report.section(
      `prettier${scope}`,
      problems.length ? 'FAIL' : 'ok',
      problems.length ? `introduced in ${problems.length} file(s)` : notes.join(' · '),
      problems,
    );
  }
  const lint = checkLint(group, { enabled: config.lint.enabled, dryRun: options.dryRun });
  if (lint.skipped) report.section(`eslint${scope}`, 'skip', lint.skipped);
  else if (options.dryRun) report.section(`eslint${scope}`, 'dry-run', '', lint.commands);
  else {
    const problems = [...lint.introduced, ...lint.errors];
    const notes = [];
    if (lint.preExisting.length)
      notes.push(`pre-existing errors on untouched lines: ${lint.preExisting.length}`);
    if (lint.skips.length) notes.push(`skipped: ${lint.skips.join('; ')}`);
    report.section(
      `eslint${scope}`,
      problems.length ? 'FAIL' : 'ok',
      problems.length ? `${problems.length} error(s) on changed lines` : notes.join(' · '),
      problems,
    );
  }
  const i18n = checkI18n(group, config.i18n);
  if (!config.i18n.files.length)
    report.section(`i18n${scope}`, 'skip', 'no translation files configured');
  else
    report.section(
      `i18n${scope}`,
      i18n.issues.length ? 'FAIL' : 'ok',
      i18n.issues.length ? `${i18n.languages.join('/')} keys out of sync` : '',
      i18n.issues,
    );
}

async function adapterSection(name, pkg, step, options, report, failOnErrors) {
  // A file this session deleted counts too: another session may still import it.
  const typed = pkg.group.some((entry) => /\.(ts|tsx|mts|cts|html)$/.test(entry.rel));
  const also = step === 'types' && typed ? (options.also?.files ?? []) : [];
  const ask = (overlay = null) =>
    pkg.adapter[step]({
      entries: pkg.group,
      dir: pkg.dir,
      config: pkg.config,
      sessionId: options.sessionId,
      dryRun: options.dryRun,
      also,
      overlay,
    });
  let result;
  try {
    result = await ask();
  } catch (error) {
    report.section(name, 'warn', `failed: ${firstLine(error.message)}`);
    return;
  }
  if (result.skipped) return report.section(name, 'skip', result.skipped);
  if (options.dryRun) return report.section(name, 'dry-run', '', result.commands ?? []);
  if (step === 'types') {
    report.section(
      name,
      result.errors.length ? 'FAIL' : 'ok',
      `${result.mode}; ${result.files} root file(s), ${result.seconds}s`,
      result.errors,
    );
    if (!result.extra) return;
    const found = { errors: result.also ?? [], checked: result.extra, entries: pkg.group };
    const sections = await crossCheck({ ...found, others: options.also, again: ask });
    for (const { status, detail, items } of sections)
      report.section(name.replace('types', 'other sessions'), status, detail, items);
    return;
  }
  if (step === 'tests')
    return report.section(
      name,
      result.ok ? 'ok' : 'FAIL',
      `${result.summary} (${result.specs.length} file(s))`,
      result.details,
    );
  const detail = result.ok
    ? 'build passed'
    : result.errors.length
      ? `${result.errors.length} error(s) in your files`
      : `failed (${result.others} error(s) elsewhere${result.failure ? `, ${result.failure}` : ''})`;
  report.section(
    name,
    result.ok ? 'ok' : result.errors.length || failOnErrors ? 'FAIL' : 'warn',
    detail,
    result.errors,
  );
}

// Loaded lazily so a broken reuse module can only skip this warning, never break verify.
async function reuseSection(options, entries, config) {
  try {
    const inventory = await import('../reuse/inventory.mjs');
    const reuse = inventory.checkReuse({
      sessionId: options.sessionId,
      files: entries.map((entry) => entry.rel),
      config,
    });
    return [reuse.status, reuse.detail, reuse.items ?? []];
  } catch (error) {
    return ['skip', `unavailable: ${firstLine(error.message)}`];
  }
}

class Report {
  lines = [];
  failed = false;

  line(text) {
    this.lines.push(text);
  }

  section(name, status, detail, items = []) {
    this.lines.push(`[${status}] ${name}${detail ? `: ${detail}` : ''}`);
    for (const item of items.slice(0, MAX_ITEMS)) this.lines.push(`  ${item}`);
    if (items.length > MAX_ITEMS) this.lines.push(`  ... and ${items.length - MAX_ITEMS} more`);
    if (status === 'FAIL') this.failed = true;
  }
}

function truncate(items, max) {
  return items.length > max
    ? `${items.slice(0, max).join(', ')}, +${items.length - max} more`
    : items.join(', ');
}

function parseArgs(argv) {
  const parsed = {
    sessionId: null,
    tests: false,
    build: false,
    files: [],
    baseline: 'session',
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tests') parsed.tests = true;
    else if (arg === '--build') parsed.build = true;
    else if (arg === '--dry-run') parsed.dryRun = true;
    else if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--baseline') parsed.baseline = argv[++i];
    else if (arg === '--files')
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) parsed.files.push(argv[++i]);
    else if (!parsed.sessionId && !arg.startsWith('--')) parsed.sessionId = arg;
  }
  parsed.sessionId ??= sessionIdFromEnv();
  return parsed;
}
