// The list a dry run of `ckit cache clean` leaves behind, and the one call that removes by it:
// the list is used once, every item is judged again, and a folder goes under a new name first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ASKED_DIR, CACHE_DIR, PLAN_TTL_MS, planFile, PLANS_DIR, readPlan } from './cache-call.mjs';
import { ownUid, sameStamp, stampOf, TOMB, tombOf } from './cache-items.mjs';
import { chromeBusy, npxBusy } from './cache-leftovers.mjs';
import { stillRuns } from './cache-procs.mjs';
import { candidates, makeContext, scan } from './cache-scan.mjs';
import { list, newId } from './installs.mjs';
import { startTicks } from './scope.mjs';
import { pluginVersion } from './version.mjs';

const KEEP_MS = 86_400_000;
const BATCH = 50;
const LOCK = path.join(CACHE_DIR, 'lock');
const OWNER = path.join(LOCK, 'owner.json');
// A lock folder without an owner is one whose maker died between two calls.
const OWNERLESS_MS = 60_000;
// The checks that are cheap enough to repeat right before one item goes.
const BUSY = { 'chrome-headless': chromeBusy, npx: npxBusy };

function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// What a dry run found, written down so that the later call removes this and nothing else.
export function writePlan(items, { only = null, older = null } = {}, now = Date.now()) {
  const plan = {
    version: 1,
    id: newId(),
    at: now,
    expires: now + PLAN_TTL_MS,
    uid: ownUid(),
    host: os.hostname(),
    kit: pluginVersion(),
    options: { only, older },
    items: items.map((item) => ({
      category: item.category,
      path: item.path,
      kind: item.kind,
      bytes: item.bytes,
      stamp: item.stamp,
      lastUse: item.lastUse,
    })),
  };
  writePrivate(planFile(plan.id), plan);
  return plan;
}

// Lists and notes of yesterday are of no use to anyone.
export function prunePlans(now = Date.now()) {
  for (const dir of [PLANS_DIR, ASKED_DIR])
    for (const name of list(dir)) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && now - stat.mtimeMs > KEEP_MS) fs.rmSync(file, { force: true });
    }
}

// The list as the command may use it: readable, young, and made by this user on this machine
// with this version of ckit, whose rules it was judged by.
export function loadPlan(id, now = Date.now()) {
  const found = readPlan(id, now);
  if (!found.ok) return found;
  const { plan } = found;
  if (plan.uid !== ownUid() || plan.host !== os.hostname())
    return { ok: false, why: 'the list was made by another user or on another machine.' };
  if (plan.kit !== pluginVersion())
    return { ok: false, why: 'the list was made by another version of ckit.' };
  return found;
}

// A list is used once: the call that renames it has it, and a second call finds none.
export function claimPlan(id) {
  const claimed = path.join(PLANS_DIR, `${id}.claimed`);
  try {
    fs.renameSync(planFile(id), claimed);
    return claimed;
  } catch {
    return null;
  }
}

function ownerOf() {
  try {
    return JSON.parse(fs.readFileSync(OWNER, 'utf8'));
  } catch {
    return null;
  }
}

function lockIsStale(now) {
  const held = ownerOf();
  if (held) return !stillRuns(Number(held.pid), held.born ?? null);
  const made = fs.statSync(LOCK, { throwIfNoEntry: false })?.mtimeMs ?? now;
  return now - made > OWNERLESS_MS;
}

// One clean at a time: two would judge and remove the same folders against each other.
export function takeLock(now = Date.now()) {
  fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(LOCK);
      const mine = { pid: process.pid, born: startTicks(process.pid) };
      fs.writeFileSync(OWNER, JSON.stringify(mine));
      // Another call may have taken the old lock for dead at the same moment and swept this one.
      return ownerOf()?.pid === process.pid;
    } catch (error) {
      if (error.code !== 'EEXIST' || !lockIsStale(now)) return false;
      fs.rmSync(LOCK, { recursive: true, force: true });
    }
  }
  return false;
}

export const dropLock = () => fs.rmSync(LOCK, { recursive: true, force: true });

const CHANGED = 'it changed after it was judged';
const changed = () => Object.assign(new Error(CHANGED), { code: 'CHANGED' });

// Removes one item or throws. A folder first gets a name nobody looks for, so that a removal
// that is interrupted leaves no half-empty folder under the name its owner knows.
export function removeItem(item, planId) {
  const stat = fs.lstatSync(item.path);
  const real = item.kind === 'file' ? stat.isFile() : stat.isDirectory();
  if (!real || !sameStamp(stampOf(stat, item.kind), item.stamp)) throw changed();
  if (item.kind === 'file') {
    fs.unlinkSync(item.path);
    return;
  }
  const tomb = TOMB.test(item.path) ? item.path : tombOf(item.path, planId);
  if (tomb !== item.path) {
    if (fs.lstatSync(tomb, { throwIfNoEntry: false }))
      throw new Error('the name it would be removed under is taken');
    fs.renameSync(item.path, tomb);
    const moved = fs.lstatSync(tomb);
    if (!moved.isDirectory() || moved.dev !== stat.dev || moved.ino !== stat.ino)
      throw new Error('another folder took its place while it was renamed');
  }
  fs.rmSync(tomb, { recursive: true, force: true });
}

// Why a listed item stays after all; null when it is still the leftover that was listed.
function skipReason(listed, found, free, ctx) {
  if (!found)
    return fs.lstatSync(listed.path, { throwIfNoEntry: false })
      ? 'ckit no longer finds it among the leftovers'
      : 'it is already gone';
  if (!free.has(found.path)) return found.reason ?? 'its group is not cleaned in this run';
  if (found.kind !== listed.kind || !sameStamp(found.stamp, listed.stamp))
    return 'it was replaced after the list was made';
  return BUSY[found.category]?.(found.path, ctx)?.reason ?? null;
}

function removeListed(found, entry, planId, receipt) {
  try {
    removeItem(found, planId);
    receipt.removed.push({ ...entry, bytes: found.bytes });
  } catch (error) {
    if (error.code === 'ENOENT') receipt.skipped.push({ ...entry, why: 'it is already gone' });
    else if (error.code === 'CHANGED') receipt.skipped.push({ ...entry, why: CHANGED });
    else receipt.failed.push({ ...entry, why: error.message });
  }
}

// Removes what is on the list and is still a leftover by a fresh scan. The scan is repeated for
// every 50 items, so that a browser or a session started meanwhile is seen before its files go.
export function applyPlan(plan, { contextOf = makeContext, batch = BATCH } = {}) {
  const receipt = { plan: plan.id, removed: [], skipped: [], failed: [] };
  const options = { only: plan.options?.only ?? null, older: plan.options?.older ?? null };
  const byGroup = new Map();
  for (const item of plan.items)
    byGroup.set(item.category, [...(byGroup.get(item.category) ?? []), item]);
  for (const [category, items] of byGroup)
    for (let at = 0; at < items.length; at += batch) {
      const ctx = contextOf(options);
      const { groups } = scan(ctx, { only: [category] });
      const seen = new Map(groups.flatMap((found) => found.items).map((item) => [item.path, item]));
      const free = new Set(candidates(groups).map((item) => item.path));
      for (const listed of items.slice(at, at + batch)) {
        const found = seen.get(listed.path);
        const label = found?.label ?? path.basename(listed.path);
        const entry = { category, path: listed.path, label, bytes: listed.bytes };
        const why = skipReason(listed, found, free, ctx);
        if (why) receipt.skipped.push({ ...entry, why });
        else removeListed(found, entry, plan.id, receipt);
      }
    }
  return receipt;
}
