#!/usr/bin/env node
// ckit hook: tells herdr why a Claude pane waits (question, plan approval, permission, MCP input,
// background work) and how to reopen its session, and offers the profile until the user answers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const STARTED = Date.now();
const CHECK_MS = Number(process.env.CLAUDE_KIT_HERDR_CHECK_MS) || 2000;
const TAIL_BYTES = 256 * 1024;
const MISSES_KEPT = 5;
const SCREEN_LINES = 30;
const WAITS = { AskUserQuestion: '❓ question', ExitPlanMode: '📋 plan approval' };
const STATES = ['blocked', 'idle', 'done', 'working'];
const pane = process.env.HERDR_ENV === '1' ? (process.env.HERDR_PANE_ID ?? '') : '';

// Labels are decoration: nothing that goes wrong here may reach the session, not even as text.
main().catch(() => {});

async function main() {
  const input = JSON.parse(await readStdin());
  const event = input?.hook_event_name;
  // Outside a herdr pane only the session start has something to do: the offer.
  if (!pane && event !== 'SessionStart') return;
  const kit = await import('../src/lib/herdr-profile.mjs');
  if (event === 'SessionStart') {
    const note = kit.sessionNote();
    if (note) process.stdout.write(`${note}\n`);
  }
  if (!pane || !kit.profileApplied()) return;
  try {
    await handle(kit.herdr, input);
  } finally {
    // After the labels, which the user is waiting to see. herdr refuses the command for a pane
    // where it does not see Claude yet, and one before 0.9.2 does not know it: both are normal.
    const { reportResume } = await import('../src/lib/herdr-resume.mjs');
    reportResume({ herdr: kit.herdr, pane, input, seq: STARTED });
  }
}

async function handle(herdr, input) {
  const { hook_event_name: event, tool_name: tool = '' } = input;
  // A report replaces every label of its source, and herdr drops one whose --seq is not above
  // the last it took from that source: `step` orders the reports of this run.
  const report = (source, step, args) => {
    const head = ['pane', 'report-metadata', pane, '--source', `ckit:claude-${source}`];
    return herdr([...head, '--agent', 'claude', '--seq', String(STARTED + step), ...args]);
  };
  const clear = (source, step = 0) => report(source, step, ['--clear-state-labels']);
  const label = (source, text, states, step = 0) => {
    const labels = states.flatMap((state) => ['--state-label', `${state}=${text}`]);
    return report(source, step, labels);
  };
  const waiting = WAITS[tool] ?? `🔐 permission · ${toolName(tool)}`;

  if (event === 'SessionStart' || event === 'UserPromptSubmit') {
    clear('ask');
    clear('bg');
    // The session queue sets this one; a waiting call the user stopped could not take it off.
    clear('queue');
  } else if (event === 'PreToolUse') {
    if (!(tool in WAITS)) return;
    label('ask', waiting, ['blocked']);
    await watch({ herdr, label, clear }, waiting, input);
  } else if (event === 'PermissionRequest') {
    // PreToolUse has reported the two dialogs; a report from here would outrun the late ones
    // of its `watch`, whose --seq is counted from the start of that run.
    if (!(tool in WAITS)) label('ask', waiting, ['blocked']);
  } else if (event === 'Elicitation') label('ask', '💬 MCP input', ['blocked']);
  else if (['PostToolUse', 'PostToolUseFailure', 'ElicitationResult'].includes(event)) clear('ask');
  else if (event === 'Stop') {
    clear('ask');
    const text = backgroundLabel(input);
    // herdr counts "waiting for background agents" as working, so that state says why as well.
    if (text) label('bg', text, ['idle', 'done', 'working']);
    else clear('bg');
  } else if (event === 'Interrupt') {
    // No Stop follows an interrupt: what the turn waited for is gone, a dialog or its place in
    // the queue. What still runs in the background is not told with this event.
    clear('ask');
    clear('queue');
  }
}

const toolName = (tool) => tool.replace(/^mcp__(claude_ai_)?/, '').replaceAll('__', ' ');

function backgroundLabel({ background_tasks: tasks, session_crons: crons }) {
  const counts = new Map();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const type = typeof task?.type === 'string' ? task.type : '';
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  const running = [...counts]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([type, count]) => `${count} ${type === 'subagent' ? 'agent' : type || 'task'}`);
  const scheduled = Array.isArray(crons) ? crons.length : 0;
  if (running.length) return `⏳ bg: ${running.join(', ')}${scheduled ? ' +⏰' : ''}`;
  return scheduled ? `⏰ ${scheduled} scheduled` : '';
}

// herdr reads a pane's state off the screen and can take a question's cursor for an idle
// prompt, where a `blocked` label never shows: the label is repeated for the state it picked.
async function watch({ herdr, label, clear }, text, input) {
  const shown = () => {
    if (answered(input)) return null;
    try {
      return JSON.parse(herdr(['agent', 'get', pane]).text).result.agent.agent_status ?? null;
    } catch {
      return null;
    }
  };
  await sleep(CHECK_MS);
  const state = shown();
  if (!state || state === 'blocked') return;
  // Steps 1 and 2 keep these late reports below the one the answer sends, whichever lands first.
  const states = STATES.filter((name) => name !== 'working' || state === 'working');
  label('ask', text, states, 1);
  clear('bg', 1);
  await saveMiss(herdr, input, state).catch(() => {});
  await sleep(CHECK_MS * 2);
  const later = shown();
  if (later === null) clear('ask', 2);
  else if (later === 'blocked') label('ask', text, ['blocked'], 2);
}

// The transcript gets the tool result when the dialog closes, whichever way it was closed.
function answered({ transcript_path: file, tool_use_id: id }) {
  if (!file || !id) return false;
  try {
    const { size } = fs.statSync(file);
    const tail = Buffer.alloc(Math.min(size, TAIL_BYTES));
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    } finally {
      fs.closeSync(fd);
    }
    return tail
      .toString('utf8')
      .split('\n')
      .some((line) => line.includes(`"tool_use_id":"${id}"`) && recordType(line) === 'user');
  } catch {
    return false;
  }
}

function recordType(line) {
  try {
    return JSON.parse(line).type;
  } catch {
    return null;
  }
}

// What herdr saw when it picked the wrong state, kept on this machine for a bug report.
async function saveMiss(herdr, { tool_name: tool }, state) {
  const { STATE_DIR } = await import('../src/lib/root.mjs');
  const { writeJson } = await import('../src/lib/memory.mjs');
  const dir = path.join(STATE_DIR, 'herdr', 'misses');
  const screen = herdr(['pane', 'read', pane, '--source', 'detection']).text;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ckit-herdr-'));
  let explained = {};
  try {
    const file = path.join(scratch, 'screen.txt');
    fs.writeFileSync(file, screen);
    const explain = ['agent', 'explain', '--file', file, '--agent', 'claude', '--json'];
    explained = JSON.parse(herdr(explain).text);
  } catch {
    // the record is still worth keeping without the rule
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  let rows = null;
  try {
    rows = JSON.parse(herdr(['pane', 'get', pane]).text).result.pane.scroll.viewport_rows;
  } catch {
    // an older herdr without the field
  }
  const at = new Date().toISOString();
  writeJson(path.join(dir, `${at.replace(/[:.]/g, '-')}.json`), {
    at,
    tool,
    shown: state,
    rule: explained.matched_rule ?? null,
    manifest: explained.manifest_version ?? null,
    rows,
    screen: screen.split('\n').slice(-SCREEN_LINES),
  });
  for (const old of fs.readdirSync(dir).sort().slice(0, -MISSES_KEPT))
    fs.rmSync(path.join(dir, old), { force: true });
}

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}
