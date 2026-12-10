// Lets a ckit command start itself again inside a memory-capped scope (`ckit guard run`).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { ROOT } from '../lib/root.mjs';

// Null when the command already runs in a scope, the guard is off or it could not start; the
// caller then carries on unguarded.
export function rerunUnderGuard(
  command,
  argv,
  { label = 'default', sessionId = null, config = loadConfig() } = {},
) {
  if (process.env.CLAUDE_KIT_GUARD_UNIT || config.memoryGuard?.enabled === false) return null;
  const bin = fileURLToPath(new URL('../../bin/ckit', import.meta.url));
  const session = sessionId ? ['--session', sessionId] : [];
  const run = spawnSync(
    process.execPath,
    [
      bin,
      'guard',
      'run',
      '--label',
      label,
      ...session,
      '--',
      process.execPath,
      bin,
      command,
      ...argv,
    ],
    // The run inside the scope works on the root this one chose, wherever it would look itself.
    { stdio: 'inherit', env: { ...process.env, CLAUDE_KIT_ROOT: ROOT } },
  );
  if (run.error) return null;
  return run.status ?? 1;
}
