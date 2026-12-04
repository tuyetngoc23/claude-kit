// Usage: ckit cache [status] [--all] [--json] | clean [--only <groups>] [--older <days>] [--list] | clean --plan <id> [--yes]
// Reports what Claude Code and other agents keep on disk, and removes leftovers nothing uses.
import fs from 'node:fs';
import { createInterface } from 'node:readline/promises';
import {
  askedFor,
  cacheCall,
  CATEGORIES,
  count,
  forgetAsked,
  NAMES,
  partsText,
  PLAN_TTL_MS,
  tally,
  wanted,
} from '../lib/cache-call.mjs';
import { dayOf, minuteOf } from '../lib/cache-items.mjs';
import {
  applyPlan,
  claimPlan,
  dropLock,
  loadPlan,
  prunePlans,
  takeLock,
  writePlan,
} from '../lib/cache-plan.mjs';
import { candidates, makeContext, refusal, scan, survey } from '../lib/cache-scan.mjs';
import { formatBytes, tilde } from '../lib/installs.mjs';

const USAGE = `usage: ckit cache [status] [--all] [--json]
       ckit cache clean [--only <group,…>] [--older <days>] [--list]
       ckit cache clean --plan <id>

Shows what Claude Code and other agents keep on this machine, and removes the leftovers that
nothing uses any more. Looking changes nothing. Removing takes two steps: \`clean\` lists what
would go and writes that list down, \`clean --plan <id>\` removes exactly that list.

  status             sizes per tool, who cleans what and when, what could go now (the default)
                     --all    also the package caches that every project shares
                     --json   the same as JSON
  clean              a dry run: what would be removed, and why the rest stays. Removes nothing.
                     --only   the groups for this run, instead of the setting \`cache.clean\`
                     --older  days without use, one number for every group
                              (never below 1 day, plugin versions never below 14)
                     --list   every item on a line of its own
  clean --plan <id>  remove the list of a dry run, which is good for 30 minutes and for one use.
                     You are asked first: by the session guard inside a Claude Code session,
                     by the command itself in a terminal.
                     --yes    your own yes, where nothing asks you (auto mode among others):
                              ! ckit cache clean --plan <id> --yes

Groups: ${CATEGORIES.join(', ')}.
Never removed: conversations and session state, memory, settings, credentials, installed
plugins, the data of other agents, shared package caches.
`;
const NOT_ASKED = `nobody was asked about this list, so nothing is removed.
  Inside a Claude Code session: run \`ckit cache clean --plan <id>\` as a command of its own
  with the Bash tool, and ckit's session guard asks the user.
  In your own terminal the command asks you. Where it cannot ask, add --yes yourself.`;
const AGAIN = '`ckit cache clean` makes a new list.';
const CONVERSATIONS =
  'Conversations are your data: Claude Code deletes them after the days shown (cleanupPeriodDays), and only in a config directory a session runs on. ckit never removes them.';
const WORD = { 'in-use': 'in use', recent: 'used recently', kept: 'kept', unknown: 'not judged' };
const SIGN = {
  written: 'last written',
  read: 'last read',
  started: 'last started',
  replaced: 'replaced',
};
// A group with more items than this is summed up unless --list asks for every line.
const LIST_UP_TO = 12;
const RECEIPT_LINES = 20;

const say = (text) => process.stdout.write(`${text}\n`);
function refuse(text, code = 1) {
  process.stderr.write(`ckit cache: ${text}\n`);
  return code;
}
const size = (bytes) => (bytes == null ? '?' : formatBytes(bytes));
const sum = (items) => items.reduce((total, item) => total + item.bytes, 0);
const free = (found) => found.items.filter((item) => item.verdict === 'clean');

function table(rows, indent = '') {
  const wide = Math.max(...rows.map(([label]) => label.length));
  const narrow = Math.max(...rows.map(([, bytes]) => bytes.length));
  return rows.map(([label, bytes, text]) =>
    `${indent}${label.padEnd(wide)}  ${bytes.padStart(narrow)}  ${text ?? ''}`.trimEnd(),
  );
}

// What can go from a group, or why nothing can.
function outcome(found) {
  if (found.blocked) return `not cleaned here: ${found.blocked}`;
  if (!found.selected) return 'left out of cleaning (cache.clean)';
  const can = free(found);
  if (can.length) return `can go: ${can.length} (${size(sum(can))})`;
  const next = Math.min(...found.items.map((item) => item.from ?? Infinity));
  if (!Number.isFinite(next)) return 'can go: none';
  // Later today: the day alone would read as if it could go already.
  const due = dayOf(next) === dayOf(Date.now()) ? minuteOf(next) : dayOf(next);
  return `can go: none · the first from ${due}`;
}

function groupText(found) {
  if (!found.items.length) return 'none';
  const parts = [count(found.items.length, found.unit)];
  if (!found.blocked)
    for (const [code, word] of Object.entries(WORD)) {
      const own = found.items.filter((item) => item.code === code);
      if (own.length) parts.push(`${own.length} ${word}`);
    }
  return [...parts, outcome(found)].join(' · ');
}

function configText(config) {
  const idle = `idle since ${config.lastWrite ? dayOf(config.lastWrite) : 'an unknown day'}`;
  const kept = `kept ${count(config.retentionDays, ['day', 'days'])}`;
  return [
    config.sessions ? `${count(config.sessions, ['session runs', 'sessions run'])} on it` : idle,
    `conversations ${size(config.parts.projects)}, ${config.sessions ? kept : 'not swept while idle'}`,
    `plugins ${size(config.parts.plugins)}`,
  ].join(' · ');
}

function sections(found, groups) {
  const row = (entry) => [entry.label, size(entry.bytes), entry.text];
  const group = (id) => groups.filter((entry) => entry.category.startsWith(id));
  const groupRow = (entry) => [entry.title, size(sum(entry.items)), groupText(entry)];
  const all = [
    [
      'Claude Code',
      [
        ...found.configs.map((config) => [
          tilde(config.dir),
          size(config.bytes),
          configText(config),
        ]),
        ...group('claude-').map(groupRow),
        ...found.temp.map(row),
      ],
    ],
    ['Leftovers of agent runs', [...group('chrome-'), ...group('npx')].map(groupRow)],
    ['Other agents', found.agents.map(row)],
    ['ckit', found.kit.map(row)],
    ['Package caches shared by every project', (found.packages ?? []).map(row)],
  ];
  return all.filter(([, rows]) => rows.length);
}

function statusLines(found, { refused, groups }) {
  const parts = sections(found, groups);
  const lines = table(
    parts.flatMap(([, rows]) => rows),
    '  ',
  );
  const out = [];
  if (found.disk)
    out.push(
      `Disk of the home directory: ${size(found.disk.free)} free of ${size(found.disk.total)}`,
    );
  let at = 0;
  for (const [title, rows] of parts) {
    out.push(title, ...lines.slice(at, at + rows.length));
    at += rows.length;
  }
  for (const note of groups.flatMap((entry) => entry.notes)) out.push(`Note: ${note}.`);
  if (found.configs.length) out.push(CONVERSATIONS);
  const can = tally(candidates(groups));
  if (refused) out.push(`ckit only reports here: ${refused}.`);
  else if (can.items)
    out.push(
      `Can go now: ${count(can.items, ['item', 'items'])}, ${size(can.bytes)}. \`ckit cache clean\` lists them with the reason for each and removes nothing.`,
    );
  else out.push('Nothing can go now.');
  if (!found.packages)
    out.push('`ckit cache --all` also measures the package caches that every project shares.');
  return out;
}

const groupJson = (found) => ({
  category: found.category,
  title: found.title,
  rule: found.rule,
  selected: found.selected,
  blocked: found.blocked,
  notes: found.notes,
  items: found.items.length,
  bytes: sum(found.items),
  canGo: { items: free(found).length, bytes: sum(free(found)) },
  stays: Object.fromEntries(
    Object.keys(WORD).map((code) => [
      code,
      found.items.filter((item) => item.code === code).length,
    ]),
  ),
});

function status(call) {
  const ctx = makeContext();
  const found = survey(ctx, { all: call.all });
  const scanned = scan(ctx);
  const canGo = tally(candidates(scanned.groups));
  const json = { ...found, refused: scanned.refused, groups: scanned.groups.map(groupJson), canGo };
  say(call.json ? JSON.stringify(json, null, 2) : statusLines(found, scanned).join('\n'));
  return 0;
}

const since = (item) =>
  item.lastUse ? `${SIGN[item.sign]} ${dayOf(item.lastUse)}` : 'left by an interrupted clean';
const itemRow = (item) => [
  `${item.verdict === 'clean' ? 'remove' : 'skip  '}  ${item.label}`,
  size(item.bytes),
  item.verdict === 'clean' ? since(item) : item.reason,
];

// A long group as one line for what goes and one line for each reason to stay.
function summed(found) {
  const can = free(found);
  const rows = can.length ? [[`remove  ${count(can.length, found.unit)}`, size(sum(can)), '']] : [];
  for (const [code, word] of Object.entries(WORD)) {
    const own = found.items.filter((item) => item.code === code);
    if (own.length) rows.push([`skip    ${count(own.length, found.unit)}`, size(sum(own)), word]);
  }
  return rows;
}

function dryLines(groups, { list }) {
  const out = [];
  for (const found of groups.filter((entry) => entry.selected && entry.items.length)) {
    out.push(`${found.title}: ${found.rule}`);
    if (found.blocked) out.push(`  not cleaned here: ${found.blocked}`);
    const each = list || found.items.length <= LIST_UP_TO;
    out.push(...table(each ? found.items.map(itemRow) : summed(found), '  '));
    out.push(...found.notes.map((note) => `  note: ${note}`));
  }
  const left = groups.filter((entry) => !entry.selected).map((entry) => entry.title);
  if (left.length) out.push(`Not in this run: ${left.join(', ')}.`);
  return out;
}

function dryRun(call, options) {
  prunePlans();
  const ctx = makeContext(options);
  const { refused, groups } = scan(ctx);
  if (refused) return refuse(`ckit only reports here: ${refused}. \`ckit cache\` shows the sizes.`);
  say('Dry run: nothing is removed.\n');
  say(dryLines(groups, call).join('\n'));
  const items = candidates(groups);
  if (!items.length) {
    say('\nNothing to remove.');
    return 0;
  }
  const plan = writePlan(items, options);
  const total = tally(items);
  say(
    `\nWould remove ${count(total.items, ['item', 'items'])}, ${size(total.bytes)}: ${partsText(total.parts)}.`,
  );
  if (!call.list && groups.some((found) => found.selected && found.items.length > LIST_UP_TO))
    say('`ckit cache clean --list` shows every item.');
  say(
    `This list is plan ${plan.id}, good for ${PLAN_TTL_MS / 60_000} minutes. To remove exactly it:`,
  );
  say(`  ckit cache clean --plan ${plan.id}`);
  return 0;
}

// On a terminal the command asks by itself; anywhere else it cannot.
async function confirmed(found) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const question = `Remove ${count(found.items, ['leftover item', 'leftover items'])} (${size(found.bytes)}) for good: ${partsText(found.parts)}? [y/N] `;
  try {
    return /^y(es)?$/i.test((await ask.question(question)).trim());
  } finally {
    ask.close();
  }
}

function receiptLines(receipt) {
  const done = tally(receipt.removed);
  const out = [
    done.items
      ? `Removed ${count(done.items, ['item', 'items'])}, ${size(done.bytes)}: ${partsText(done.parts)}.`
      : 'Removed nothing.',
  ];
  const listed = (title, entries) => {
    if (!entries.length) return;
    const rows = entries
      .slice(0, RECEIPT_LINES)
      .map((entry) => [`${NAMES[entry.category][0]} ${entry.label}`, size(entry.bytes), entry.why]);
    out.push(title, ...table(rows, '  '));
    if (entries.length > rows.length) out.push(`  … and ${entries.length - rows.length} more`);
  };
  listed(`Stayed, ${receipt.skipped.length}:`, receipt.skipped);
  listed(`Failed, ${receipt.failed.length}:`, receipt.failed);
  if (receipt.failed.some((entry) => entry.category !== 'claude-logs'))
    out.push(
      `A folder that could not be removed completely is now named <name>.ckit-trash-${receipt.plan}; the next \`ckit cache clean\` lists it again.`,
    );
  return out;
}

async function remove(call) {
  const refused = refusal(makeContext());
  if (refused) return refuse(`ckit only reports here: ${refused}.`);
  const found = loadPlan(call.plan);
  if (!found.ok) return refuse(`${found.why} ${AGAIN}`);
  const asked = call.yes || askedFor(call.plan, found.sha256) || (await confirmed(found));
  if (asked === false) return refuse('you answered no, so nothing is removed.');
  if (!asked) return refuse(NOT_ASKED);
  if (!takeLock())
    return refuse('another `ckit cache clean` is at work; try again when it is done.');
  try {
    const claimed = claimPlan(call.plan);
    if (!claimed) return refuse(`this list was used a moment ago. ${AGAIN}`);
    const receipt = applyPlan(found.plan);
    say(receiptLines(receipt).join('\n'));
    fs.rmSync(claimed, { force: true });
    forgetAsked(call.plan);
    prunePlans();
    return receipt.failed.length ? 1 : 0;
  } finally {
    dropLock();
  }
}

export async function run(argv) {
  const call = cacheCall(argv.map((text) => ({ text })));
  if (call.help) {
    say(USAGE);
    return 0;
  }
  const { error, only, older } = wanted(call);
  if (error) return refuse(`${error}\n${USAGE}`, 2);
  if (call.action === 'status') return status(call);
  return call.plan ? remove(call) : dryRun(call, { only, older });
}
