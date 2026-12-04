#!/usr/bin/env node
// ckit hook: states the language convention at SessionStart (stdout → context) and for every subagent.
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/lib/config.mjs';
import { readPolicyText } from '../src/lib/policy-text.mjs';

const DEFAULT_FILE = fileURLToPath(new URL('./lang-policy.md', import.meta.url));

let input;
try {
  input = JSON.parse(await readStdin());
} catch {
  process.exit(0);
}

const { langPolicy } = loadConfig();
const text =
  langPolicy?.enabled === false ? null : readPolicyText(DEFAULT_FILE, { custom: langPolicy?.file });
if (text && input?.hook_event_name === 'SessionStart') {
  process.stdout.write(`${text}\n`);
} else if (text && input?.hook_event_name === 'SubagentStart') {
  const hookSpecificOutput = { hookEventName: 'SubagentStart', additionalContext: text };
  process.stdout.write(JSON.stringify({ hookSpecificOutput }));
}

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}
