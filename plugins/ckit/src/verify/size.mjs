import { makeMatcher } from '../lib/glob.mjs';

export const SIZE_LIMIT = 800;
export const DEFAULT_INCLUDE = ['**/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'];
export const DEFAULT_EXCLUDE = [
  '**/*.spec.*',
  '**/*.test.*',
  '**/*.stories.*',
  '**/*.d.ts',
  '**/*.gen.ts',
  '**/node_modules/**',
];

// Lines as the editor and `wc -l` count them: a trailing newline adds none.
export function lineCount(text) {
  if (!text) return 0;
  const lines = text.split('\n').length;
  return text.endsWith('\n') ? lines - 1 : lines;
}

// Fails a file this session created or pushed over the cap, and one over the cap that grew; one
// over the cap before the session that did not grow is only reported.
export function checkSize(entries, options = SIZE_LIMIT) {
  const {
    limit = SIZE_LIMIT,
    include,
    exclude,
  } = typeof options === 'number' ? { limit: options } : (options ?? {});
  const matches = makeMatcher({
    include: include ?? DEFAULT_INCLUDE,
    exclude: exclude ?? DEFAULT_EXCLUDE,
  });
  const result = { failures: [], preExisting: [] };
  for (const entry of entries) {
    if (entry.current === null || !matches(entry.rel)) continue;
    const after = lineCount(entry.current);
    if (after <= limit) continue;
    const before = entry.base === null ? 0 : lineCount(entry.base);
    if (before <= limit) {
      const origin = entry.base === null ? 'new file' : `was ${before}`;
      result.failures.push(
        `${entry.rel}: ${after} lines (limit ${limit}; ${origin}): move one concern to its own file`,
      );
    } else if (after > before) {
      result.failures.push(
        `${entry.rel}: ${after} lines, over the limit before this session (${before}) and ${after - before} longer: split the concern you touched, or name the user's decision to defer`,
      );
    } else {
      result.preExisting.push(
        `${entry.rel}: ${after} lines (over the limit before this session, not longer)`,
      );
    }
  }
  return result;
}
