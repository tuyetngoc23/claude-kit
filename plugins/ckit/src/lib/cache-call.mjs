// How `ckit cache` reads its words, what the session guard answers to the one call that deletes,
// and the note that the user was asked about it. The guard and the command share this reading.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatBytes } from './installs.mjs';
import { STATE_DIR } from './root.mjs';

export const CATEGORIES = [
  'claude-versions',
  'claude-plugins',
  'claude-logs',
  'chrome-headless',
  'npx',
];
export const NAMES = {
  'claude-versions': ['Claude Code binary', 'Claude Code binaries'],
  'claude-plugins': ['plugin version', 'plugin versions'],
  'claude-logs': ['MCP log', 'MCP logs'],
  'chrome-headless': ['headless Chrome folder', 'headless Chrome folders'],
  npx: ['npx copy', 'npx copies'],
};
export const PLAN_ID = /^[a-z0-9]+-[a-f0-9]{6}$/;
export const CACHE_DIR = path.join(STATE_DIR, 'cache');
export const PLANS_DIR = path.join(CACHE_DIR, 'plans');
export const ASKED_DIR = path.join(CACHE_DIR, 'asked');
// A list is good for half an hour: long enough to read it, too short for the machine to change much.
export const PLAN_TTL_MS = 30 * 60_000;
// For a guard that crashed and can no longer read the command properly.
export const CACHE_CHANGE = /\bckit\b[\s\S]*\bcache\b[\s\S]*\bclean\b[\s\S]*--plan\b/;

const SWITCHES = {
  '--all': 'all',
  '--json': 'json',
  '--list': 'list',
  '--yes': 'yes',
  '--help': 'help',
  '-h': 'help',
};
const VALUED = { '--only': 'only', '--older': 'older', '--plan': 'plan' };
const ACTIONS = ['status', 'clean'];
const KINDS = ['dir', 'file'];
const ASKED = /(?:^|\n)cache clean: plan ([a-z0-9]+-[a-f0-9]{6}) deletes /;
const LITERAL =
  'cache clean: write the command literally (no variables or command substitution), so the user can see which list it deletes.';
const NO_YES =
  'cache clean: `--yes` is the word of the user, typed by them in their own terminal. Run `ckit cache clean --plan <id>` without it, and the user is asked.';
const AGAIN = '`ckit cache clean` makes a new list.';

export const planFile = (id) => path.join(PLANS_DIR, `${id}.json`);
export const count = (number, [one, many]) => `${number} ${number === 1 ? one : many}`;

// `words` are shell words as the guard reads them: `text`, and `dynamic` for one that holds a
// variable or a substitution. The command itself passes its arguments the same way.
export function cacheCall(words) {
  const call = { only: null, older: null, plan: null, unknown: null, missing: null, words: [] };
  for (const name of Object.values(SWITCHES)) call[name] = false;
  for (let i = 0; i < words.length; i++) {
    const { text, dynamic } = words[i];
    const cut = text.startsWith('--') ? text.indexOf('=') : -1;
    const name = cut > 0 ? text.slice(0, cut) : text;
    if (Object.hasOwn(SWITCHES, text)) call[SWITCHES[text]] = true;
    else if (Object.hasOwn(VALUED, name)) {
      const value = cut > 0 ? text.slice(cut + 1) : words[++i]?.text;
      if (value === undefined) call.missing ??= name;
      else call[VALUED[name]] = value;
    } else if (text.startsWith('-') && !dynamic) call.unknown ??= text;
    else call.words.push(words[i]);
  }
  const [first, ...rest] = call.words;
  const action = first?.text ?? 'status';
  const dynamic = words.some((word) => word.dynamic);
  // A word built from a variable may turn out to be `clean`, or to carry `--plan`.
  const open = !first || Boolean(first.dynamic) || action === 'clean';
  return {
    ...call,
    action,
    dynamic,
    words: rest.map((word) => word.text),
    changes: dynamic ? open : action === 'clean' && call.plan != null,
  };
}

function wrongUse(call) {
  if (call.unknown) return `unknown option ${call.unknown}`;
  if (call.missing) return `${call.missing} needs a value`;
  if (!ACTIONS.includes(call.action)) return `unknown action "${call.action}"`;
  if (call.words.length) return `unexpected word "${call.words[0]}"`;
  const given = (names) => names.find((name) => call[name] != null && call[name] !== false);
  const [status, listing] = [call.action === 'status', call.plan == null];
  const stray = status
    ? given(['only', 'older', 'plan', 'list', 'yes'])
    : given(listing ? ['all', 'json', 'yes'] : ['all', 'json', 'only', 'older', 'list']);
  if (!stray) return null;
  if (status) return `--${stray} belongs to \`ckit cache clean\``;
  return listing
    ? `--${stray} does not go with a dry run`
    : `--${stray} does not go with --plan: a list is removed as it was made`;
}

// What the options ask for, or the reason the call cannot be understood.
export function wanted(call) {
  const error = wrongUse(call);
  if (error) return { error };
  const only = call.only?.split(',').filter(Boolean) ?? null;
  const strange = only?.find((id) => !CATEGORIES.includes(id));
  if (strange !== undefined || only?.length === 0)
    return { error: `--only takes names from: ${CATEGORIES.join(', ')}` };
  const older = call.older == null ? null : Number(call.older);
  if (older != null && !(/^\d+$/.test(call.older) && older >= 1))
    return { error: '--older takes a whole number of days, 1 or more' };
  if (call.plan != null && !PLAN_ID.test(call.plan))
    return { error: '--plan takes the id that `ckit cache clean` printed' };
  return { error: null, only, older };
}

// How many items of which group, and how large: of a scan, of a list, of a receipt.
export function tally(items) {
  const parts = CATEGORIES.map((category) => {
    const own = items.filter((item) => item.category === category);
    return { category, items: own.length, bytes: own.reduce((sum, item) => sum + item.bytes, 0) };
  }).filter((part) => part.items);
  return {
    items: items.length,
    bytes: parts.reduce((sum, part) => sum + part.bytes, 0),
    parts,
  };
}

export const partsText = (parts) =>
  parts
    .map((part) => `${count(part.items, NAMES[part.category])} (${formatBytes(part.bytes)})`)
    .join(', ');

const whole = (value) => Number.isInteger(value) && value >= 0;
const isItem = (item) =>
  item !== null &&
  typeof item === 'object' &&
  CATEGORIES.includes(item.category) &&
  KINDS.includes(item.kind) &&
  typeof item.path === 'string' &&
  path.isAbsolute(item.path) &&
  Number.isFinite(item.bytes) &&
  item.bytes >= 0 &&
  whole(item.stamp?.dev) &&
  whole(item.stamp?.ino);

function isPlan(plan, id) {
  if (plan === null || typeof plan !== 'object' || plan.version !== 1 || plan.id !== id)
    return false;
  if (!Number.isFinite(plan.at) || !Number.isFinite(plan.expires)) return false;
  return Array.isArray(plan.items) && plan.items.length > 0 && plan.items.every(isItem);
}

const no = (why) => ({ ok: false, why });

// The list of a dry run, read strictly: the guard prints what it holds, and the command removes
// by it. The sums are counted from the items, so a list cannot describe itself as smaller.
export function readPlan(id, now = Date.now()) {
  if (!PLAN_ID.test(String(id))) return no('this is not the id of a list.');
  let text;
  try {
    text = fs.readFileSync(planFile(id), 'utf8');
  } catch (error) {
    return no(
      error.code === 'ENOENT'
        ? 'there is no list with this id; it may have been used already.'
        : 'the list cannot be read.',
    );
  }
  let plan;
  try {
    plan = JSON.parse(text);
  } catch {
    plan = null;
  }
  if (!isPlan(plan, id)) return no('the list cannot be read.');
  if (plan.at > now || plan.expires <= now || plan.expires - plan.at > PLAN_TTL_MS)
    return no('the list is older than 30 minutes.');
  const sha256 = createHash('sha256').update(text).digest('hex');
  return { ok: true, plan, sha256, ...tally(plan.items) };
}

// One line, so that it can be found again in the text the user was shown.
export const askText = (read) =>
  `cache clean: plan ${read.plan.id} deletes ${count(read.items, ['leftover item', 'leftover items'])} (${formatBytes(read.bytes)}) from this machine for good: ${partsText(read.parts)}. Nothing of it can be restored. \`ckit cache clean\` printed the list; the command checks every item again and skips what is in use by then.`;

// The session guard's answer. Looking and a dry run are free; removing is the user's decision,
// and they are asked with the numbers of exactly this list. `final`: it cannot be undone.
export function cacheVerdict(call, { now = Date.now(), read = readPlan } = {}) {
  if (call.help || !call.changes) return null;
  if (call.dynamic) return { decision: 'deny', reason: LITERAL };
  if (call.yes) return { decision: 'deny', reason: NO_YES };
  const found = read(call.plan, now);
  if (!found.ok) return { decision: 'deny', reason: `cache clean: ${found.why} ${AGAIN}` };
  return { decision: 'ask', reason: askText(found), final: true };
}

const askedFile = (id) => path.join(ASKED_DIR, `${id}.json`);

// Called by the guard with the text it is about to show the user. A note is written only when
// that text holds the full question for a list as it is on disk right now. Never throws.
export function noteAsked(reason, session = null, now = Date.now()) {
  try {
    const id = ASKED.exec(String(reason))?.[1];
    const found = id ? readPlan(id, now) : null;
    if (!found?.ok || !String(reason).split('\n').includes(askText(found))) return false;
    fs.mkdirSync(ASKED_DIR, { recursive: true, mode: 0o700 });
    const note = { plan: id, sha256: found.sha256, session, at: now };
    const tmp = `${askedFile(id)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(note)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, askedFile(id));
    return true;
  } catch {
    return false;
  }
}

// Whether the guard asked the user about this very list: same id, same content, not long ago.
export function askedFor(id, sha256, now = Date.now()) {
  try {
    const note = JSON.parse(fs.readFileSync(askedFile(id), 'utf8'));
    const age = now - note.at;
    return note.plan === id && note.sha256 === sha256 && age >= 0 && age < PLAN_TTL_MS;
  } catch {
    return false;
  }
}

export const forgetAsked = (id) => fs.rmSync(askedFile(id), { force: true });
