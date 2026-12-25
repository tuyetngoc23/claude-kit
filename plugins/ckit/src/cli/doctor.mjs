// ckit doctor: where ckit looks for the project, its state and config, and which tools it found.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attributionState, describeAttribution } from '../lib/attribution.mjs';
import { defaultConfigDir, readSettings, settingsFile } from '../lib/claude-settings.mjs';
import { configLayers, gitMode, loadConfig } from '../lib/config.mjs';
import { describeProtected } from '../lib/git-branches.mjs';
import { commitRulesInForce, protectedInForce, remotesWithoutDefault } from '../lib/git-gate.mjs';
import { commitStatus } from '../lib/git-rules-commit.mjs';
import { describeStatus as describeProfile, profileStatus } from '../lib/herdr-profile.mjs';
import { swapCredit } from '../lib/grant.mjs';
import { onPath } from '../lib/installs.mjs';
import {
  floorOf,
  formatMB,
  pressureText,
  readMemory,
  readPressure,
  swapText,
} from '../lib/memory.mjs';
import { canSeeSockets, hasProcNet } from '../lib/net.mjs';
import { hasProc } from '../lib/procfs.mjs';
import { resolveFrom } from '../lib/project.mjs';
import {
  CONFIG_DIR,
  GIT_ROOT,
  IN_GIT,
  packageJson,
  projectHash,
  PROJECT_STATE_DIR,
  ROOT,
  sessionIdFromEnv,
  STATE_DIR,
} from '../lib/root.mjs';
import { isAvailable } from '../lib/scope.mjs';
import { labelOf, queueSettings, readQueue } from '../lib/session-queue.mjs';
import { lookupTypescript } from '../lib/typescript.mjs';
import { stateVersion } from '../lib/upgrade.mjs';
import { compareVersions, pluginVersion } from '../lib/version.mjs';
import { detectAdapter } from '../verify/adapters/index.mjs';

export function run() {
  const lines = [];
  const base = loadConfig();
  const current = pluginVersion();
  lines.push(`ckit ${current} · node ${process.version} · plugin ${pluginRoot()}`);
  lines.push(
    `root ${ROOT}${IN_GIT ? ' (git)' : GIT_ROOT ? ` (git root ${GIT_ROOT})` : ' (not a git repository)'} · hash ${projectHash()}`,
  );
  lines.push(
    `state ${PROJECT_STATE_DIR}${fs.existsSync(PROJECT_STATE_DIR) ? '' : ' (not created yet)'}`,
  );
  lines.push(`state dir ${STATE_DIR} · config dir ${CONFIG_DIR}`);
  lines.push(stampLine(current));
  for (const layer of configLayers()) {
    const state = layer.error ? `error: ${layer.error}` : layer.value ? 'loaded' : 'absent';
    lines.push(`config ${state.padEnd(7)} ${layer.file}`);
  }
  lines.push(
    `policy.git ${gitLabel(base.policy.git)} · policy.installs ${base.policy.installs} · memoryGuard ${String(base.memoryGuard.enabled)} (systemd ${isAvailable() ? 'available' : 'unavailable'}) · langPolicy ${String(base.langPolicy.enabled)}`,
  );
  if (gitMode(base.policy.git) === 'working-branches')
    lines.push(...protectedLines(), ...commitLines());
  lines.push(memoryLine(base));
  lines.push(speedLine(base.speedPolicy));
  lines.push(queueLine(base.sessionQueue));
  lines.push(platformLine(), ...advisorLines());
  const profile = profileStatus();
  lines.push(
    `herdr profile ${describeProfile(profile)}${profile.file ? ` · ${profile.file}` : ''}`,
  );
  for (const dir of packages()) {
    const adapter = detectAdapter(dir, base);
    const { copy, own } = lookupTypescript({ dir });
    const used = copy ? `${copy.version} (${copy.source})` : 'none';
    const typescript = own ? `${used}, the project's ${own} cannot be called` : used;
    const tools = [
      'prettier',
      'eslint',
      'vitest',
      'jest',
      'vite',
      'next',
      'storybook',
      '@angular/cli',
      'karma',
    ]
      .filter((name) => resolveFrom(dir, `${name}/package.json`))
      .join(', ');
    lines.push(
      `package ${path.relative(ROOT, dir) || '.'} · adapter ${adapter.name} · typescript ${typescript} · tools ${tools || 'none'}`,
    );
  }
  const session = sessionIdFromEnv();
  lines.push(`session id ${session ?? 'not in env (pass it as the first argument)'}`);
  lines.push(
    `ckit on PATH: ${onPath('ckit') ?? 'no (plugin bin/ is added by the SessionStart hook)'}`,
  );
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

// A value nobody defined is read as "readonly". Outside a repository "readonly" has nothing to
// protect, while "working-branches" judges a write by the repository it goes to.
function gitLabel(value) {
  const mode = gitMode(value);
  const unknown = mode === value ? '' : ` (${JSON.stringify(value)} is not a mode)`;
  if (IN_GIT) return `${mode}${unknown}`;
  return mode === 'working-branches'
    ? `${mode} (outside a repository too: a write is judged by the repository it goes to)`
    : `${mode}${unknown} (off: not a git repository)`;
}

// The branches Claude may not write to here. A remote's default branch is among them only when
// git has it on record, which a remote that was added by hand lacks.
function protectedLines() {
  try {
    const found = protectedInForce(ROOT);
    const scope = found.repository ? '' : ' (a repository adds its own in its config)';
    const hints = remotesWithoutDefault(ROOT).map(
      (remote) =>
        `  remote ${remote} has no default branch on record, so that branch is protected only when the list names it: git remote set-head ${remote} --auto`,
    );
    return [`protected branches ${describeProtected(found.patterns)}${scope}`, ...hints];
  } catch (error) {
    return [`protected branches unknown (${error.message})`];
  }
}

// What a commit of Claude has to keep to here, and whether Claude Code still asks for its line.
function commitLines() {
  try {
    const rules = commitStatus(commitRulesInForce(ROOT));
    return [...rules, `  ${describeAttribution(attributionState(defaultConfigDir()))}`];
  } catch (error) {
    return [`commit rules unknown (${error.message})`];
  }
}

// The last part is Claude Code's own variable: without it every agent runs at the session's effort.
function speedLine(policy) {
  const agents = process.env.CLAUDE_CODE_SUBAGENT_EFFORT;
  const effort = agents ? `effort ${agents}` : 'the effort of the session';
  const chosen = [
    policy.exploreModel && `searches on ${policy.exploreModel}`,
    policy.buildModel && `builds on ${policy.buildModel}`,
    policy.clearContextTokens && `clear-context note from ${policy.clearContextTokens} tokens`,
  ].filter(Boolean);
  return `speedPolicy ${String(policy.enabled)} · effort note ${String(policy.effortNote)} · plans at effort ${policy.planEffort ?? 'not set'}${chosen.map((part) => ` · ${part}`).join('')} · agents at ${effort} (CLAUDE_CODE_SUBAGENT_EFFORT${agents ? '' : ' not set'})`;
}

function queueLine(config) {
  const settings = queueSettings(config);
  const tickets = readQueue();
  const modes = [...settings.modes].join(', ') || 'no mode';
  const queue = tickets.length
    ? `${tickets.length} in the queue, first ${labelOf(tickets[0])}`
    : 'nobody in the queue';
  const atOnce = { 2: 'two', 3: 'three', 4: 'four' }[settings.lanes];
  const how = atOnce ? `work ${atOnce} at a time` : 'take turns';
  return `sessionQueue ${String(settings.enabled)} · release ${settings.release} · ${modes} and headless runs ${how} · a call waits ${Math.round(settings.sliceMs / 60_000)} min at a time · ${queue}`;
}

// Free swap is the room the memory guard works with: with little of it jobs queue and are
// stopped sooner, which is worth knowing before the guard is blamed for it.
function memoryLine(config) {
  const mem = readMemory();
  const small = mem.swapTotalMB != null && mem.totalMB != null && mem.swapTotalMB < mem.totalMB / 4;
  const credit = swapCredit({ ...mem, setting: config.memoryGuard?.swapCredit });
  // Where the system gives its own verdict on memory (macOS), that is what the guard goes by.
  const psi = readPressure();
  const verdict = psi.level ? ` · ${pressureText(psi)}` : '';
  return `memory RAM ${formatMB(mem.totalMB)} · ${swapText(mem)}${small ? ', under a quarter of the RAM: heavy jobs wait longer and are stopped sooner' : ''}${verdict} · guard floor ${formatMB(floorOf(config))} · swap credit ${formatMB(credit)}`;
}

// Which of its two ways ckit takes on this machine to see processes, sockets and running jobs.
function platformLine() {
  const sockets = hasProcNet()
    ? '/proc'
    : canSeeSockets()
      ? 'lsof'
      : 'nothing (lsof is missing: ckit serve cannot find a dev server)';
  return `platform ${process.platform} · processes from ${hasProc() ? '/proc and ps' : 'ps'} · sockets from ${sockets} · guard jobs kept as ${isAvailable() ? 'systemd scopes' : 'notes in the state dir'}`;
}

// Claude Code stops consulting an advisor; a config directory that still names one is told so.
function advisorLines() {
  try {
    const file = settingsFile(defaultConfigDir());
    const { advisorModel } = readSettings(file).data;
    if (typeof advisorModel !== 'string' || !advisorModel) return [];
    return [
      `advisorModel ${advisorModel} · ${file} · Claude Code's advisor is deprecated: off from 2027-01-05 UTC, or from 2027-01-20 for accounts through AWS or Google Cloud, and the key does nothing after that. Choose one model with /model`,
    ];
  } catch {
    return [];
  }
}

// A stamp above this copy means another config directory or an open session runs a newer ckit.
function stampLine(current) {
  const stamp = stateVersion();
  const newer = stamp != null && compareVersions(stamp, current) > 0;
  const hint = newer ? ' (newer than this copy: update it, see "Updating" in the README)' : '';
  return `newest ckit that has used the state dir: ${stamp ?? 'none yet'}${hint}`;
}

function pluginRoot() {
  return path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
}

// Root plus workspace packages (package.json `workspaces`) or top-level folders with a package.json.
export function packages() {
  const found = new Set();
  if (fs.existsSync(path.join(ROOT, 'package.json'))) found.add(ROOT);
  const pkg = packageJson(ROOT);
  const patterns = Array.isArray(pkg.workspaces)
    ? pkg.workspaces
    : (pkg.workspaces?.packages ?? []);
  const dirs = patterns.length
    ? patterns.flatMap((pattern) => expand(pattern))
    : fs
        .readdirSync(ROOT, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules',
        )
        .map((entry) => path.join(ROOT, entry.name));
  for (const dir of dirs) if (fs.existsSync(path.join(dir, 'package.json'))) found.add(dir);
  return [...found];
}

function expand(pattern) {
  const base = path.join(ROOT, pattern.replace(/\/?\*+.*$/, ''));
  if (!pattern.includes('*')) return [base];
  try {
    return fs
      .readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(base, entry.name));
  } catch {
    return [];
  }
}
