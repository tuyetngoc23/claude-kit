#!/usr/bin/env node
// Fails when the repository holds text that must not be published: internal names and hosts,
// personal paths and emails, credentials. Usage: node scripts/check-public.mjs [dir]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const REPO = path.resolve(process.argv[2] ?? path.join(path.dirname(SELF), '..'));
const PATTERNS = [
  ['internal host', /\bgitlab\./i],
  ['home path', /\/(home|Users)\/[A-Za-z]/],
  [
    'email',
    /[\w.+-]+@(?!example\.com\b|users\.noreply\.github\.com\b)[\w-]+(\.[\w-]+)*\.[a-z]{2,}/i,
  ],
  ['aws key', /\bAKIA[0-9A-Z]{16}\b/],
  ['github token', /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  // The bare name is a common branch name that the kit protects by default; only the ref is flagged.
  ['internal branch', /\borigin\/develop\b/],
];
// Names that must not be published cannot be listed in a published file: one per line, untracked.
const NAMES_FILE = '.check-public.local';
const names = readNames();
const NAMES = names.length ? new RegExp(`\\b(${names.join('|')})\\b`, 'i') : null;
if (NAMES) PATTERNS.unshift(['internal name', NAMES]);
const SKIP_DIRS = new Set(['node_modules', '.git']);
const SKIP_FILES = new Set(['package-lock.json']);
const BINARY = /\.(png|jpe?g|gif|webp|ico|pdf|zip|t?gz|woff2?|ttf|lockb)$/i;
const MAX_BYTES = 2 * 1024 * 1024;

const hits = [];
for (const file of listFiles()) {
  if (
    path.resolve(file) === SELF ||
    path.basename(file) === NAMES_FILE ||
    SKIP_FILES.has(path.basename(file)) ||
    BINARY.test(file)
  )
    continue;
  if (path.basename(file).startsWith('.env')) {
    hits.push(`${rel(file)}: env file must not be committed`);
    continue;
  }
  let text;
  try {
    if (fs.statSync(file).size > MAX_BYTES) continue;
    text = fs.readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  text.split('\n').forEach((line, index) => {
    for (const [kind, pattern] of PATTERNS) {
      const match = pattern.exec(line);
      if (match) hits.push(`${rel(file)}:${index + 1}: ${kind}: ${match[0]}`);
    }
  });
}
for (const email of commitEmails()) {
  if (NAMES?.test(email)) hits.push(`git history: commit email ${email}`);
}
if (hits.length) {
  console.error(
    `check-public: ${hits.length} finding(s)\n${hits.map((hit) => `  ${hit}`).join('\n')}`,
  );
  process.exit(1);
}
console.log(`check-public: clean (${REPO})`);

function readNames() {
  try {
    return fs
      .readFileSync(path.join(REPO, NAMES_FILE), 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// Tracked and untracked files that git would commit; a plain directory walk outside git.
function listFiles() {
  const run = spawnSync('git', ['-C', REPO, 'ls-files', '-co', '--exclude-standard', '-z'], {
    encoding: 'utf8',
  });
  if (run.status === 0)
    return run.stdout
      .split('\0')
      .filter(Boolean)
      .map((name) => path.join(REPO, name))
      .filter((file) => fs.existsSync(file) && fs.statSync(file).isFile());
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) found.push(file);
    }
  };
  walk(REPO);
  return found;
}

function commitEmails() {
  const run = spawnSync('git', ['-C', REPO, 'log', '--format=%ae'], { encoding: 'utf8' });
  return run.status === 0 ? new Set(run.stdout.split('\n').filter(Boolean)) : [];
}

function rel(file) {
  return path.relative(REPO, file);
}
