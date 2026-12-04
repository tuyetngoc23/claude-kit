import fs from 'node:fs';
import path from 'node:path';
import { firstLine, importFrom } from '../lib/project.mjs';
import { nearestPackageDir, ROOT } from '../lib/root.mjs';

const normalize = (text) => text.replace(/\r\n?/g, '\n');

// "introduced" = this session broke formatting; "pre-existing" = the file was already unformatted.
// Prettier comes from the package that owns each file, so monorepo packages keep their own setup.
export async function checkFormat(entries, { enabled = 'auto', dryRun = false } = {}) {
  if (enabled === false) return { skipped: 'disabled (prettier.enabled)' };
  const result = { introduced: [], preExisting: [], errors: [], skips: [], tools: [] };
  const groups = groupByPackage(entries.filter((entry) => entry.current !== null));
  if (!groups.size) return { skipped: 'no files to format' };
  for (const [dir, group] of groups) {
    let prettier;
    try {
      prettier = await importFrom(dir, 'prettier');
    } catch {
      result.skips.push(`${label(dir)}: prettier is not installed`);
      continue;
    }
    result.tools.push(`${label(dir)}: prettier ${prettier.version ?? ''}`.trim());
    if (dryRun) continue;
    const ignorePath = [...new Set([ROOT, dir])]
      .flatMap((base) => ['.gitignore', '.prettierignore'].map((name) => path.join(base, name)))
      .filter((file) => fs.existsSync(file));
    for (const entry of group) await checkEntry(prettier, entry, ignorePath, result);
  }
  if (!result.tools.length) return { skipped: result.skips.join('; ') };
  return result;
}

async function checkEntry(prettier, entry, ignorePath, result) {
  const info = await prettier.getFileInfo(entry.abs, { ignorePath });
  if (info.ignored || !info.inferredParser) return;
  const options = {
    ...(await prettier.resolveConfig(entry.abs, { editorconfig: true })),
    filepath: entry.abs,
  };
  const current = normalize(entry.current);
  try {
    if (await prettier.check(current, options)) return;
  } catch (error) {
    result.errors.push(`${entry.rel}: ${firstLine(error.message)}`);
    return;
  }
  if (entry.base === null || (await isFormatted(prettier, normalize(entry.base), options))) {
    result.introduced.push(entry.rel);
    return;
  }
  const formatted = new Set((await prettier.format(current, options)).split('\n'));
  const lines = current.split('\n');
  const offending = [...entry.changed]
    .sort((a, b) => a - b)
    .filter((line) => lines[line - 1]?.trim() && !formatted.has(lines[line - 1]));
  if (offending.length) result.introduced.push(`${entry.rel} (lines ${summarize(offending)})`);
  else result.preExisting.push(entry.rel);
}

export function groupByPackage(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const dir = nearestPackageDir(entry.abs ?? path.join(ROOT, entry.rel));
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(entry);
  }
  return groups;
}

export function label(dir) {
  return path.relative(ROOT, dir) || '.';
}

async function isFormatted(prettier, text, options) {
  try {
    return await prettier.check(text, options);
  } catch {
    return false;
  }
}

function summarize(lines) {
  return lines.length > 6 ? `${lines.slice(0, 6).join(', ')}, ...` : lines.join(', ');
}
