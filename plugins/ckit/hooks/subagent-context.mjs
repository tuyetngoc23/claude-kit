#!/usr/bin/env node
// ckit SubagentStart hook: Explore and Plan start without the project's instructions, so they get
// the configured files (AGENTS.md, CLAUDE.local.md by default) here. Silent for other payloads.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/lib/config.mjs';
import { ROOT } from '../src/lib/root.mjs';

const AGENT_TYPES = new Set(['Explore', 'Plan']);
// Claude Code replaces longer context with a file path and a 2,000-character preview.
const MAX_CHARS = 9_500;

let input;
try {
  input = JSON.parse(await readStdin());
} catch {
  process.exit(0);
}

if (input?.hook_event_name === 'SubagentStart' && AGENT_TYPES.has(input.agent_type)) {
  const files = loadConfig().subagentContext?.files ?? [];
  const parts = files
    .map((name) => [name, readText(path.join(ROOT, name))?.trim()])
    .filter(([, text]) => text);
  if (parts.length) {
    const context = parts
      .map(([name, text]) => `Contents of ${name} (repo root):\n\n${text}`)
      .join('\n\n');
    const names = parts.map(([name]) => name).join(', ');
    const pointer = `Read ${names} at the repo root (${ROOT}) before you start.`;
    const additionalContext = context.length > MAX_CHARS ? pointer : context;
    const hookSpecificOutput = { hookEventName: 'SubagentStart', additionalContext };
    process.stdout.write(JSON.stringify({ hookSpecificOutput }));
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}
