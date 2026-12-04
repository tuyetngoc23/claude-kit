// Usage: ckit reuse [session-id] [--like <words>[, <words>]] [--uses <Name|Class.member>] [--files <paths...>] [--all]
// Lists uncommitted declarations written by other sessions so new code can reuse them.
import { loadConfig } from '../lib/config.mjs';
import { ROOT, sessionIdFromEnv } from '../lib/root.mjs';
import {
  buildInventory,
  findUses,
  ownerLabel,
  readerNotes,
  UsageError,
} from '../reuse/inventory.mjs';
import { rankLike } from '../reuse/similarity.mjs';
import { detectAdapter } from '../verify/adapters/index.mjs';

const MAX_LINES = 40;
const USAGE =
  'usage: ckit reuse [session-id] [--like <words>[, <words>]] [--uses <Name|Class.member>] [--files <paths...>] [--all]\n';

export function run(argv) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const base = loadConfig();
    const adapter = detectAdapter(ROOT, base);
    const config = loadConfig({ adapterDefaults: adapter.defaults(ROOT, base) });
    const context = {
      fileOrder: config.reuse.fileOrder ?? [],
      roles: Object.entries(config.reuse.fileRoles ?? {}).map(([role, re]) => [
        role,
        new RegExp(re),
      ]),
      featureRoot: config.reuse.featureRoot,
    };
    const inventory = buildInventory({
      sessionId: options.sessionId ?? sessionIdFromEnv(),
      files: options.files,
      config,
    });
    const lines = [summary(inventory)];
    if (options.uses) lines.push(...usesReport(inventory, options.uses));
    else if (options.like) lines.push(...likeReport(inventory, options.like, context));
    else lines.push(...listing(inventory, options.all, context));
    console.log(lines.join('\n'));
    return 0;
  } catch (error) {
    console.error(`parallel-reuse: ${String(error.message).split('\n')[0]}`);
    return error instanceof UsageError ? 2 : 1;
  }
}

function summary(inventory) {
  const others = new Map();
  let unattributed = 0;
  for (const symbol of inventory.symbols) {
    if (symbol.mine) continue;
    for (const id of symbol.by) {
      if (id === 'unattributed') unattributed++;
      else others.set(id, inventory.activity.get(id));
    }
  }
  const yours = inventory.own.size
    ? `${inventory.own.size} file(s)`
    : 'none recorded (pass --files if you edited files)';
  const owners = [...others].map(([id]) => ownerLabel({ by: [id] }, inventory).slice(1, -1));
  if (unattributed) owners.push(`unattributed (${unattributed} symbol(s))`);
  const notes = readerNotes(inventory).map((note) => ` | ${note}`);
  return `parallel-reuse: ${inventory.files} changed source file(s) vs HEAD ${inventory.head}${notes.join('')} | yours: ${yours} | others: ${owners.join(', ') || 'none'}`;
}

function listing(inventory, all, context) {
  const shown = inventory.symbols.filter(
    (symbol) => all || (!symbol.mine && symbol.visibility === 'public'),
  );
  if (!shown.length)
    return [all ? 'No uncommitted declarations.' : 'Nothing in progress by others to reuse.'];
  const byFile = new Map();
  for (const symbol of shown) byFile.set(symbol.rel, [...(byFile.get(symbol.rel) ?? []), symbol]);
  const rank = (rel) => fileRank(rel, context.fileOrder);
  const files = [...byFile.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const lines = [];
  const printed = new Set();
  for (const rel of files) {
    const symbols = byFile.get(rel).sort((a, b) => a.line - b.line);
    const labels = new Set(symbols.map((symbol) => ownerLabel(symbol, inventory)));
    const perSymbol = labels.size > 1;
    if (lines.length + 2 > MAX_LINES) break;
    lines.push(perSymbol ? rel : `${rel} ${[...labels][0]}`);
    for (const symbol of symbols) {
      if (lines.length >= MAX_LINES) break;
      const owner = perSymbol ? ` ${ownerLabel(symbol, inventory)}` : '';
      lines.push(`  ${describe(symbol, inventory, context)}${owner}`);
      printed.add(symbol);
    }
  }
  const rest = shown.filter((symbol) => !printed.has(symbol));
  if (rest.length) {
    const restFiles = new Set(rest.map((symbol) => symbol.rel)).size;
    lines.push(
      `… ${rest.length} more symbol(s) in ${restFiles} file(s): rerun with --all, or narrow with --like <words>`,
    );
  }
  lines.push(
    'Import, never copy; ask the user before editing a file another owner changed; report each reuse (/ckit:parallel-reuse).',
  );
  return lines;
}

function likeReport(inventory, query, context) {
  const matches = rankLike(query, inventory.symbols);
  if (!matches.length)
    return [`--like ${query}: no match among ${inventory.symbols.length} in-progress symbol(s)`];
  const lines = [`--like ${query}: ${matches.length} match(es)`];
  for (const { symbol, score } of matches) {
    lines.push(
      `  ${score.toFixed(2)} ${describe(symbol, inventory, context)}  ${symbol.rel} ${ownerLabel(symbol, inventory)}`,
    );
    if (symbol.doc) lines.push(`       ${symbol.doc}`);
  }
  return lines;
}

function usesReport(inventory, query) {
  const { declared, importers, committed, committedSpecs, mentions } = findUses(inventory, query);
  const lines = [];
  if (declared.length)
    for (const symbol of declared)
      lines.push(
        `--uses ${query}: ${symbol.rel}:${symbol.line} (${symbol.change === 'new' ? '+' : '~'}${symbol.exported ? ', exported' : ''}) ${ownerLabel(symbol, inventory)}`,
      );
  else lines.push(`--uses ${query}: not an uncommitted declaration; importers are listed anyway`);
  const specs = importers.filter(({ rel }) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(rel)).length;
  const list = importers
    .slice(0, 8)
    .map(({ rel, owner }) => `${rel} ${ownerLabel(owner, inventory)}`)
    .join(', ');
  lines.push(
    `  uncommitted importers (${importers.length}${specs ? `, ${specs} test(s)` : ''}): ${list || 'none'}${importers.length > 8 ? ', …' : ''}`,
  );
  lines.push(
    `  committed importers: ${committed} (+${committedSpecs} test) | mentions without import: ${mentions.length}${mentions.length ? ` (${mentions.slice(0, 3).join(', ')}${mentions.length > 3 ? ', …' : ''})` : ''}`,
  );
  return lines;
}

// Flags tell the reader when a symbol must move before it can be imported (component/routes file,
// another feature) or is not exported at all.
function describe(symbol, inventory, context) {
  const flags = [];
  if (!symbol.exported) flags.push(symbol.visibility === 'public' ? 'local' : symbol.visibility);
  for (const [role, regex] of context.roles) {
    if (!regex.test(symbol.rel)) continue;
    if (role === 'component' && symbol.kind === 'class') continue;
    flags.push(`${role} file`);
  }
  const feature = featureOf(symbol.rel, context.featureRoot);
  const ownFeatures = new Set(
    [...inventory.own].map((rel) => featureOf(rel, context.featureRoot)).filter(Boolean),
  );
  if (feature && ownFeatures.size && !ownFeatures.has(feature)) flags.push('other feature');
  const marks = flags.map((flag) => ` [${flag}]`).join('');
  return `${symbol.change === 'new' ? '+' : '~'} ${symbol.signature} :${symbol.line}${marks}`;
}

function featureOf(rel, featureRoot) {
  if (!featureRoot) return null;
  const prefix = `${featureRoot.replace(/\/$/, '')}/`;
  if (!rel.startsWith(prefix)) return null;
  return rel.slice(prefix.length).split('/')[0] || null;
}

function fileRank(rel, order) {
  const index = order.findIndex((suffix) => rel.includes(suffix));
  return index < 0 ? order.length : index;
}

function parseArgs(argv) {
  const parsed = { sessionId: null, like: '', uses: '', files: [], all: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const values = () => {
      const list = [];
      while (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) list.push(argv[++i]);
      return list;
    };
    if (arg === '--all') parsed.all = true;
    else if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--like') parsed.like = values().join(' ').trim();
    else if (arg === '--uses') parsed.uses = argv[++i] ?? '';
    else if (arg === '--files') parsed.files.push(...values());
    else if (i === 0 && !arg.startsWith('--')) parsed.sessionId = arg;
    else throw new UsageError(`unknown argument "${arg}"`);
  }
  if (argv.includes('--like') && !parsed.like) throw new UsageError('--like needs words');
  if (argv.includes('--uses') && !parsed.uses) throw new UsageError('--uses needs a name');
  return parsed;
}
