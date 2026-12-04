#!/usr/bin/env node
// ckit hook: states the install rule at SessionStart and to every subagent, and at Stop holds
// Claude to removing what it installed for the task. The asking itself is session-guard's job.
import fs from 'node:fs';
import { installPolicy } from '../src/lib/install-gate.mjs';
import {
  formatBytes,
  leftovers,
  markEnded,
  markStarted,
  pruneState,
  takeEvents,
  temporaryEntries,
} from '../src/lib/installs.mjs';

let input;
try {
  input = JSON.parse(await readStdin());
} catch {
  process.exit(0);
}

// A failure here must never get in the way of the session; the guard on Bash commands stands alone.
try {
  if (installPolicy() !== 'allow') handle(input ?? {});
} catch (error) {
  process.stderr.write(`install-guard: ${error.message}\n`);
}

function handle({ hook_event_name: event, session_id: session, stop_hook_active: stopping }) {
  if (event === 'SessionStart') return sessionStart(session);
  if (event === 'SubagentStart')
    return write({ hookSpecificOutput: { hookEventName: event, additionalContext: rules() } });
  if (event === 'Stop') return stop(session, stopping);
  if (event === 'SessionEnd') return markEnded(session);
}

function sessionStart(session) {
  markStarted(session);
  pruneState();
  const lines = [rules()];
  const mine = temporaryEntries(session);
  if (mine.length)
    lines.push(
      `install-guard: still installed for this session: ${names(mine)}. Remove with \`ckit installs remove\` when the run is over.`,
    );
  const orphans = leftovers(session);
  if (orphans.length)
    lines.push(
      `install-guard: earlier sessions left temporary installs behind: ${names(orphans)}. Tell the user, then remove them with \`ckit installs remove --orphans\`.`,
    );
  process.stdout.write(`${lines.join('\n')}\n`);
}

// Claude is sent back once to clean up; if it stops again without doing so, the user is told.
function stop(session, stopping) {
  const mine = temporaryEntries(session);
  if (mine.length && !stopping)
    return write({
      decision: 'block',
      reason: `install-guard: still installed for this task: ${names(mine)}. Run \`ckit installs remove\` now and tell the user what the receipt says. If one of them is worth keeping, that is the user's decision: run \`ckit installs keep <name> --why "<reason>"\` so they are asked.`,
    });
  if (mine.length)
    return write({
      systemMessage: `install-guard: Claude stopped without removing what it installed temporarily: ${names(mine)}. Run \`ckit installs remove\` yourself (\`! ckit installs remove\`), or ask Claude to.`,
    });
  const summary = receipt(takeEvents(session));
  if (summary) write({ systemMessage: summary });
}

function receipt(events) {
  const of = (type) => events.filter((event) => event.type === type);
  const list = (items) => [...new Set(items.flatMap((event) => event.names ?? []))].join(', ');
  const removed = of('remove');
  const parts = [];
  if (removed.length) {
    const bytes = removed.reduce((sum, event) => sum + (event.bytes ?? 0), 0);
    parts.push(`removed the temporary install of ${list(removed)} (${formatBytes(bytes)})`);
  }
  if (of('keep').length) parts.push(`kept ${list(of('keep'))} with your approval`);
  return parts.length ? `install-guard: ${parts.join('; ')}.` : '';
}

function names(entries) {
  return entries
    .map((entry) => {
      const where = entry.kind === 'tool' ? 'tool' : entry.label;
      return `${entry.names.join(', ')} (${where}, ${formatBytes(entry.bytes)})`;
    })
    .join('; ');
}

function rules() {
  return fs.readFileSync(new URL('./install-policy.md', import.meta.url), 'utf8').trim();
}

function write(output) {
  process.stdout.write(JSON.stringify(output));
}

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}
