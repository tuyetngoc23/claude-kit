#!/usr/bin/env node
// ckit hook: refuses unguarded heavy Bash commands (and names the guarded one to run), sends dev
// servers to the one every session shares, and stops leftover guard scopes. Wired in hooks.json.
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from '../src/lib/config.mjs';
import {
  classifyHeavy,
  GUARD_COMMAND,
  SERVE_COMMAND,
  serveCommand,
  wrapCommand,
} from '../src/lib/heavy.mjs';
import { guardJobs, stopJobs } from '../src/lib/jobs.mjs';
import { sharedKill } from '../src/lib/kills.mjs';
import {
  floorOf,
  formatMB,
  readMemory,
  readPressure,
  sessionTag,
  swapText,
} from '../src/lib/memory.mjs';
import { packageScripts } from '../src/lib/policy.mjs';
import { packageDirOf, ROOT } from '../src/lib/root.mjs';
import { isAvailable } from '../src/lib/scope.mjs';
import { placeOf, readRecords, samePlace } from '../src/lib/serve.mjs';

const GUARDED =
  /(^|[\s;&|(])ckit (guard run|verify)\b|(^|\/)bin\/ckit\b|memory-guard\/scripts\/guard\.mjs|verify-changes\/scripts\/verify\.mjs/;
// Cheap first look; whether the word is a command is decided by parsing the line.
const KILLER = /\b(kill|pkill|killall|fuser)\b/;
// Claude Code ends a command it stops with SIGTERM and kills it 1.5 s later (seen with 2.1.358).
const KILLED_AFTER_MS = Number(process.env.CLAUDE_KIT_GUARD_KILLED_AFTER_MS) || 2500;

let input;
try {
  input = JSON.parse(await readStdin());
} catch {
  process.exit(0);
}

// The guard never blocks a tool call because of its own failure.
try {
  const config = loadConfig();
  const mode = config.memoryGuard?.enabled ?? 'auto';
  if (mode !== false) handle(input, mode, floorOf(config));
} catch {
  process.exit(0);
}

function handle(
  {
    hook_event_name: event,
    session_id: sessionId,
    tool_name: tool,
    tool_input: toolInput = {},
    cwd,
  },
  mode,
  floorMB,
) {
  const session8 = sessionTag(sessionId);
  if (event === 'SessionStart') return sessionStart(cwd || ROOT);
  if (event === 'Stop') return stop(session8);
  // No Stop hook follows an interrupt, and nothing a hook prints then is read.
  if (event === 'Interrupt') return void interrupted(session8).catch(() => {});
  if (event === 'SessionEnd') return stopScopes((scope) => scope.session8 === session8);
  if (tool !== 'Bash') return;
  const command = toolInput.command ?? '';
  // A skill's inline command starts while the skill loads, not through the Bash tool.
  if (event === 'PreToolUse' || event === 'PreSkillShellCommand')
    return preToolUse(command, sessionId, cwd || ROOT, mode, event);
  if (event === 'PostToolUse' || event === 'PostToolUseFailure')
    return postToolUse(event, command, session8, floorMB);
}

// Without a systemd user manager the guard cannot cap anything, so it only enforces when told to.
function preToolUse(command, sessionId, cwd, mode, event) {
  const scripts = packageScripts(packageDirOf(cwd));
  const heavy = classifyHeavy(command, { scripts });
  const guarding = () => mode === 'enforce' || isAvailable();
  if (heavy?.server && guarding()) return deny(serverReason(heavy.server.command), event);
  if (heavy && guarding()) {
    return deny(
      `memory-guard: this command starts a heavy process (${heavy.label}) without a memory cap; the machine shares its RAM with other sessions. Run it as:\n${wrapCommand(command, { label: heavy.label, sessionId })}\nIt queues while RAM is short, caps the job, kills leftovers and reports the peak. Give the Bash call a 10-minute timeout or run it in the background.`,
      event,
    );
  }
  if (!KILLER.test(command) || !guarding()) return;
  const kill = sharedKill(command, { session8: sessionTag(sessionId), scripts });
  if (kill) deny(killReason(kill, sessionId), event);
}

function killReason(kill, sessionId) {
  const own = `\`${GUARD_COMMAND} release --session ${sessionId}\``;
  const reasons = {
    server: `this would kill a dev server, and every session working in its directory shares it. Leave it running: it stops by itself when unused. If it has to be restarted, use \`ckit serve stop\`, which refuses while another session is using the server; a server started outside ckit is the user's to stop.`,
    browser: `a kill by name ends the headless browser of every session. End your own with \`${GUARD_COMMAND} release --label chrome\`.`,
    wide: `a kill by the name "${kill.name}" ends the dev servers and the jobs of every session. Stop your own jobs with ${own}, or name one process by its pid.`,
    job: `process ${kill.pid} belongs to a job of another session (${kill.session}). Stop only your own jobs: ${own}.`,
  };
  return `memory-guard: ${reasons[kill.kind]}`;
}

// A directory has one dev server. Started under `guard run`, each session would get its own.
function serverReason(command) {
  const how = command
    ? `Run:\n${serveCommand(command)}`
    : `This command starts one together with other work: start the server on its own with \`${SERVE_COMMAND} --shell '<its command>'\`, then run the rest.`;
  return `memory-guard: this starts a dev server, and a directory has one dev server that every session working in it shares. ${how}\nIt answers as soon as the server listens, or at once when it already runs, and prints the URL to use. Do not run it in the background and do not stop the server afterwards: it stops by itself when unused.`;
}

function postToolUse(event, command, session8, floorMB) {
  const notes = [];
  if (event === 'PostToolUseFailure' || GUARDED.test(command))
    notes.push(...stopLeftovers(session8));
  const mem = readMemory();
  if (mem.availableMB != null && mem.availableMB < floorMB) {
    // A system that calls its own memory normal (macOS) still starts a job: nothing to wait for.
    const { level } = readPressure();
    if (level !== 'normal')
      notes.push(
        `only ${formatMB(mem.availableMB)} available${level ? ` and the system reports memory pressure (${level})` : ''}; run \`${GUARD_COMMAND} release\` or wait before the next heavy job`,
      );
  }
  if (notes.length) context(event, `memory-guard: ${notes.join('; ')}`);
}

function stop(session8) {
  const notes = stopLeftovers(session8);
  if (notes.length) context('Stop', `memory-guard: ${notes.join('; ')}`);
}

function sessionStart(cwd) {
  const mem = readMemory();
  const running = guardJobs();
  process.stdout.write(
    `memory-guard: available ${formatMB(mem.availableMB)} of ${formatMB(mem.totalMB)} · ${swapText(mem)} · ${running.length} guard job(s) running${sharedServers(cwd)}\n`,
  );
}

// Says which dev server already runs for this directory, so the session reuses it from the start.
function sharedServers(cwd) {
  const records = readRecords().filter((record) => record.port);
  if (!records.length) return '';
  const here = placeOf(cwd);
  const mine = records
    .filter((record) => record.top === here.top)
    .map(
      (record) =>
        `http://localhost:${record.port} (${record.name}${samePlace(record, here) ? '' : ` in ${record.pkg}`})`,
    );
  return mine.length
    ? ` · dev server of this directory, shared: ${mine.join(', ')}; \`${SERVE_COMMAND}\` reuses it`
    : '';
}

// What a runner of this session left when it ended without stopping its job, as a killed one does.
function stopLeftovers(session8) {
  return stopScopes((scope) => scope.session8 === session8 && !scope.runnerAlive);
}

// The runner of the command that was stopped may still be ending its job, and is killed when
// that takes too long: what it leaves then is found by a second look, after that kill.
async function interrupted(session8) {
  const mine = guardJobs().filter((job) => job.session8 === session8);
  stopJobs(mine.filter((job) => !job.runnerAlive));
  if (!mine.some((job) => job.runnerAlive)) return;
  await sleep(KILLED_AFTER_MS);
  stopLeftovers(session8);
}

function stopScopes(select) {
  return stopJobs(guardJobs().filter(select)).map(
    ({ job, killed }) =>
      `stopped leftover ${job.plain ? 'job' : 'scope'} ${job.unit} (${killed} process(es))`,
  );
}

function deny(permissionDecisionReason, hookEventName = 'PreToolUse') {
  write({
    hookSpecificOutput: { hookEventName, permissionDecision: 'deny', permissionDecisionReason },
  });
}

function context(hookEventName, additionalContext) {
  write({ hookSpecificOutput: { hookEventName, additionalContext } });
}

function write(output) {
  process.stdout.write(JSON.stringify(output));
}

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}
