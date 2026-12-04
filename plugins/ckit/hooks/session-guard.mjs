#!/usr/bin/env node
// ckit hook: the entry of the session guard, wired in hooks.json for SessionStart, the tool and
// skill events and both ends of a turn. Built-ins only, so it answers when the guard cannot load.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HANDLER = new URL('./session-guard-handler.mjs', import.meta.url);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const NO_PROMPT_MODES = new Set(['dontAsk', 'bypassPermissions']);
const INLINE = 'PreSkillShellCommand';

let input;
try {
  input = JSON.parse(await readStdin());
} catch {
  process.exit(0);
}

try {
  const { run } = await import(HANDLER.href);
  await run(input);
} catch (error) {
  // Any other event keeps the plain hook error: nothing runs unchecked because of it.
  if (!askUnchecked(error)) throw error;
}

// A shell command the guard could not judge is the user's to allow, so it becomes a prompt, and
// a refusal where nobody can be asked: a skill's inline command, a mode without prompts.
function askUnchecked(error) {
  const event = input?.hook_event_name;
  const before = event === 'PreToolUse' || event === INLINE;
  if (!before || !SHELL_TOOLS.has(input.tool_name)) return false;
  const what = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  let refusal = '';
  if (event === INLINE)
    refusal =
      'Nobody can be asked while a skill loads, so it is refused: run it with the Bash tool, which asks the user.';
  else if (NO_PROMPT_MODES.has(input.permission_mode))
    refusal =
      'Nobody can be asked in this permission mode, so it is refused until the guard runs again.';
  const hookSpecificOutput = {
    hookEventName: event,
    permissionDecision: refusal ? 'deny' : 'ask',
    permissionDecisionReason: `session-guard could not run (${what.slice(0, 300)}${location(error)}), so this command was not checked against the git policy and the install rules. ${refusal || 'Approve it only if you would run it yourself.'}`,
  };
  process.stdout.write(JSON.stringify({ hookSpecificOutput }));
  return true;
}

// A syntax error behind import() names no file. Node prints one only for a module it loads as
// the main module, so the handler is loaded once more that way to find it.
function location(error) {
  const spot = (text) => /file:\/\/\S+?:\d+/.exec(text ?? '')?.[0];
  const reload = () =>
    spawnSync(process.execPath, [fileURLToPath(HANDLER)], { encoding: 'utf8', timeout: 3000 });
  try {
    const found = spot(error?.stack) ?? spot(reload().stderr);
    if (!found) return '';
    const line = found.slice(found.lastIndexOf(':'));
    return ` at ${fileURLToPath(found.slice(0, -line.length))}${line}`;
  } catch {
    return '';
  }
}

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}
