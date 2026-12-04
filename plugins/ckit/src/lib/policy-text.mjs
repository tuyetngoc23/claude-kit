// The text a policy hook states to the model. A file of the user replaces the bundled one entirely.
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from './root.mjs';

// In order: the file the config names, a file of the bundled name in the config directory, the
// bundled file. An empty or unreadable one is skipped.
export function readPolicyText(bundled, { custom = null, configDir = CONFIG_DIR } = {}) {
  const candidates = [custom, path.join(configDir, path.basename(bundled)), bundled];
  for (const file of candidates.filter(Boolean)) {
    try {
      const content = fs.readFileSync(file, 'utf8').trim();
      if (content) return content;
    } catch {
      // try the next candidate
    }
  }
  return null;
}
