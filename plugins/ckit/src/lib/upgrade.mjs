// Brings the state an older ckit left behind up to date and tells the user once after an update.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJson } from './memory.mjs';
import { readJson, STATE_DIR } from './root.mjs';
import { compareVersions, isVersion, pluginVersion } from './version.mjs';

const STAMP = path.join(STATE_DIR, 'version.json');
const CHANGELOG = fileURLToPath(new URL('../../CHANGELOG.md', import.meta.url));

// Steps `{ name, run }`, oldest first. Every session start runs them all, because a session on an
// older copy keeps writing the old shape: a step looks for that shape and does nothing without it.
export const MIGRATIONS = [];

// The newest ckit that has run on this state; older copies never lower it.
export const stateVersion = () => readJson(STAMP)?.version ?? null;

// Never throws: a session must start even when the state cannot be read or written.
export function upgradeState({ version = pluginVersion(), steps = MIGRATIONS } = {}) {
  const failed = [];
  for (const step of steps) {
    try {
      step.run();
    } catch (error) {
      failed.push(`${step.name} (${error.message})`);
    }
  }
  const notes = failed.length
    ? [`ckit: could not bring older state up to date: ${failed.join('; ')}. Run \`ckit doctor\`.`]
    : [];
  const from = stateVersion();
  try {
    if (isVersion(version) && compareVersions(from, version) < 0) {
      writeJson(STAMP, { version, previous: from, at: new Date().toISOString() });
      if (isVersion(from))
        notes.push(`ckit updated ${from} → ${version}. What changed: ${CHANGELOG}`);
    }
  } catch (error) {
    notes.push(`ckit: could not record its version in the state directory (${error.message}).`);
  }
  return { from, version, notice: notes.join('\n') || null };
}
