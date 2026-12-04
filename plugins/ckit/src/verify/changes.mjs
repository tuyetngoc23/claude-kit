import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  baselineFile,
  isSessionId,
  readAbsent,
  readManifest,
  toRepoPath,
} from '../lib/manifest.mjs';
import { ROOT } from '../lib/root.mjs';

const MAX_BUFFER = 32 * 1024 * 1024;

// Compares each recorded file with the session baseline (HEAD when none exists).
export function collectChanges({ sessionId, files, baseline }) {
  const session = isSessionId(sessionId);
  const listed = files.length
    ? files.map((file) => toRepoPath(file, { cwd: process.cwd() })).filter(Boolean)
    : session
      ? readManifest(sessionId)
      : [];
  const useSession = session && baseline !== 'head';
  const absent = useSession ? readAbsent(sessionId) : new Set();
  const entries = [];
  for (const rel of new Set(listed)) {
    const abs = path.join(ROOT, rel);
    const current = readText(abs);
    if (current === undefined) continue;
    const snapshot = useSession ? baselineFile(sessionId, rel) : null;
    let base;
    let fromHead = false;
    if (snapshot && fs.existsSync(snapshot)) base = readText(snapshot) ?? null;
    else if (absent.has(rel)) base = null;
    else {
      base = gitShowHead(rel);
      fromHead = true;
    }
    if (base === current) continue;
    const status = current === null ? 'deleted' : base === null ? 'added' : 'modified';
    entries.push({
      rel,
      abs,
      base,
      current,
      status,
      fromHead,
      changed: changedLines(base, current),
    });
  }
  return { entries, recorded: listed.length };
}

function readText(file) {
  try {
    return fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : undefined;
  } catch (error) {
    return error.code === 'ENOENT' ? null : undefined;
  }
}

function gitShowHead(rel) {
  const result = spawnSync('git', ['show', `HEAD:${rel}`], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  });
  return result.status === 0 ? result.stdout : null;
}

function changedLines(base, current) {
  if (current === null) return new Set();
  if (base === null) return new Set(current.split('\n').map((_, index) => index + 1));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-diff-'));
  try {
    fs.writeFileSync(path.join(dir, 'a'), base);
    fs.writeFileSync(path.join(dir, 'b'), current);
    const { stdout = '' } = spawnSync(
      'git',
      ['diff', '--no-index', '--no-color', '--no-ext-diff', '-U0', 'a', 'b'],
      {
        cwd: dir,
        encoding: 'utf8',
        maxBuffer: MAX_BUFFER,
      },
    );
    const lines = new Set();
    for (const [, start, length = '1'] of stdout.matchAll(
      /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm,
    )) {
      for (let line = Number(start); line < Number(start) + Number(length); line++) lines.add(line);
    }
    return lines;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
