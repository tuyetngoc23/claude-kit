// Claude Code transcripts: where they are, where a session ran, their records reduced to the
// fields the reports read, and the prompts of a turn. The format is internal to Claude Code.
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './root.mjs';

const NEWLINE = 10;
const HINT_CHARS = 120;
const HEAD_STEPS = [16 * 1024, 256 * 1024];
const TAIL_STEPS = [256 * 1024, 4 * 1024 * 1024];
// A turn is 1.5 MB at the median and one record can be larger, so a prompt is looked for far back.
const PROMPT_STEPS = [256 * 1024, 4 * 1024 * 1024, 32 * 1024 * 1024];
const TYPE_FIRST = /^\{"type":"([\w-]+)"/;
const HEAD_CHARS = 200;
const LEAD_CHARS = 400;
// A record of the user names its type before anything nested; an answer has its message first.
const USER_FIRST = /^\{"parentUuid":[^{[]*"type":"user"/;
const PROMPT_ID = /"promptId":"([^"]+)"/;
// What an interrupt leaves behind and what a tool returned, told by the start of the message.
const INTERRUPT = /"content":\[\{"type":"text","text":"\[Request interrupted/;
const RESULT = /"content":\[\{[^{}[\]]*"type":"tool_result"/;
// The model named by the answer a resume leaves behind, which no model gave.
export const SYNTHETIC = '<synthetic>';
// What `/effort max` and `/effort auto` answer; the answer is kept as a user record.
const EFFORT_SET = /^<local-command-stdout>(?:Set effort level to|Effort level set to) ([\w-]+)/;
const MODEL_CALLS = path.join('subagents', 'model-calls', 'calls.jsonl.record');
// Bookkeeping lines begin with their type. These kinds are large or unused, so they are not parsed.
const UNREAD = new Set([
  'api-request-blob',
  'api-request-shape',
  'data-flow-records',
  'file-history-snapshot',
  'file-history-delta',
  'last-prompt',
  'session-owner',
  'ai-title',
  'mode',
  'atis-latch',
  'tools-used',
  'agent-name',
  'derived-from',
  'queue-operation',
]);

export function listTranscripts(configDir) {
  const base = path.join(configDir, 'projects');
  return names(base).flatMap((project) =>
    names(path.join(base, project))
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => entry(path.join(base, project, name)))
      .filter(Boolean),
  );
}

function entry(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    return { id: path.basename(file, '.jsonl'), file, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function names(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

// Where a session ran and when it began, from the start of the file: a first prompt with a
// large paste pushes both further in, so a longer piece is read only when the short one fails.
export function headOf(file) {
  let found = { cwd: null, startedAt: null };
  for (const bytes of HEAD_STEPS) {
    const { text, whole } = readHead(file, bytes);
    const startedAt = Date.parse(/"timestamp":"([^"]+)"/.exec(text)?.[1]);
    found = {
      cwd: parse(/"cwd":("(?:[^"\\]|\\.)*")/.exec(text)?.[1]),
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
    };
    if (whole || (found.cwd && found.startedAt !== null)) break;
  }
  return found;
}

function readHead(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buffer, 0, bytes, 0);
    return { text: buffer.toString('utf8', 0, read), whole: read < bytes };
  } catch {
    return { text: '', whole: true };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The effort a session ran at last: its latest answer that names one, or an `/effort` typed
// after it.
export function effortAtEnd(file) {
  return fromTail(file, effortOf);
}

// What the next request of a session reads again and on which model: `{ tokens, model }` of its
// latest answer, or null.
export function contextAtEnd(file) {
  return fromTail(file, contextOf);
}

// A few large records can fill the short piece, so a longer one is read when it fails.
function fromTail(file, pick) {
  for (const bytes of TAIL_STEPS) {
    const { text, whole } = readTail(file, bytes);
    const lines = text.split('\n');
    for (let index = lines.length - 1; index >= 0; index--) {
      const found = pick(lines[index]);
      if (found) return found;
    }
    if (whole) break;
  }
  return null;
}

function readTail(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, bytes));
    const read = fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return { text: buffer.toString('utf8', 0, read), whole: buffer.length === size };
  } catch {
    return { text: '', whole: true };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// An answer without a level, such as an API error or the note a resume leaves, decides nothing.
function effortOf(line) {
  if (UNREAD.has(TYPE_FIRST.exec(line)?.[1])) return null;
  const record = parse(line);
  if (!record || typeof record !== 'object' || record.isSidechain) return null;
  if (record.type === 'assistant')
    return typeof record.effort === 'string' && !record.isApiErrorMessage ? record.effort : null;
  if (record.type !== 'user' || record.isCompactSummary || record.isMeta) return null;
  const content = record.message?.content;
  return typeof content === 'string' ? (EFFORT_SET.exec(content)?.[1] ?? null) : null;
}

// An agent, an API error and the answer a resume leaves say nothing about the conversation.
function contextOf(line) {
  if (UNREAD.has(TYPE_FIRST.exec(line)?.[1])) return null;
  const record = parse(line);
  if (record?.type !== 'assistant' || record.isSidechain || record.isApiErrorMessage) return null;
  const { usage, model } = record.message ?? {};
  if (!usage || model === SYNTHETIC) return null;
  return { tokens: readTokens(usage), model: model ?? null };
}

// A request reads its new input, what it adds to the cache and what it takes from it.
export function readTokens(usage) {
  return (
    (usage.input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0)
  );
}

// The user's records at the end of a transcript, as `{ id, kind, by, queued, text }`, when the
// prompt with `promptId` is the latest prompt there. Null when it is not, undefined without a file.
export function promptTrail(file, promptId, { deep = true } = {}) {
  const steps = deep ? PROMPT_STEPS : PROMPT_STEPS.slice(0, 1);
  for (const bytes of steps) {
    const { text, whole } = readTail(file, bytes);
    if (!text) return undefined;
    // A piece that is not the whole file begins inside a record.
    const lines = text.split('\n').slice(whole ? 0 : 1);
    const rows = lines.map(userRow).filter(Boolean);
    const at = rows.findLastIndex((row) => row.kind === 'prompt' && row.id === promptId);
    if (at >= 0 && rows.slice(at + 1).some((row) => row.kind === 'prompt')) return null;
    if (at >= 0 && (whole || bytes === steps.at(-1) || reaches(rows, at))) return rows;
    if (whole) break;
  }
  return null;
}

// A message typed into a running turn adds to that turn, which the records before it tell.
const reaches = (rows, at) =>
  !rows[at].queued ||
  rows.slice(0, at).some((row) => row.kind !== 'other' && row.id !== rows[at].id);

// How a session that follows a clear began: `{ from }` with the approved plan of session `from`,
// null with anything else, undefined while its first prompt is not written yet.
export function planStart(file) {
  for (const bytes of HEAD_STEPS) {
    const { text, whole } = readHead(file, bytes);
    // The last line of a piece is cut short, or is still being written.
    const lines = text.split('\n').slice(0, -1);
    const at = lines.findIndex(userLead);
    if (at >= 0) return planOf(parse(lines[at]), lines.slice(0, at));
    if (whole) return undefined;
  }
  return null;
}

// Claude Code sends an approved plan itself, without a prompt id. Of the sessions the new one
// derives from, the first is the one it follows; the others are that session's own history.
function planOf(record, before) {
  if (!record?.planContent || record.origin?.kind !== 'auto-continuation' || record.promptId)
    return null;
  const origin = before.find((line) => TYPE_FIRST.exec(line)?.[1] === 'derived-from');
  const sessions = parse(origin)?.sessions;
  const parent = Array.isArray(sessions) ? sessions[0] : null;
  return parent?.via === 'clear' && typeof parent.id === 'string' ? { from: parent.id } : null;
}

// The prompt id on the latest record of the user, which names the turn a session stopped in:
// null when that record has none, undefined when no such record is found.
export function lastPromptId(file) {
  const found = fromTail(file, (line) => {
    const lead = userLead(line);
    return lead ? { id: PROMPT_ID.exec(lead)?.[1] ?? null } : null;
  });
  return found ? found.id : undefined;
}

// The start of a record of the user on the main thread, up to its type.
function userLead(line) {
  const lead = USER_FIRST.exec(line.slice(0, LEAD_CHARS))?.[0];
  return lead?.includes('"isSidechain":false') ? lead : null;
}

// Only a line that may be a prompt is parsed: tool results are most of a file, and the result
// of a shell command names an origin of its own further in.
function userRow(line) {
  const lead = userLead(line);
  if (!lead) return null;
  const id = PROMPT_ID.exec(lead)?.[1] ?? null;
  const head = line.slice(0, LEAD_CHARS);
  if (RESULT.test(head)) return { id, kind: 'result' };
  const named = line.includes('"origin":{') || line.includes('"promptSource":"');
  const prompt = named ? promptOf(parse(line)) : null;
  if (prompt) return { id, kind: 'prompt', ...prompt };
  return { id, kind: INTERRUPT.test(head) ? 'interrupt' : 'other' };
}

// A prompt names where it came from. A person's has the origin "human"; a headless run has none.
function promptOf(record) {
  if (!record || (!record.origin && !record.promptSource)) return null;
  const content = record.message?.content;
  const blocks = Array.isArray(content) ? content : [];
  if (blocks.some((block) => block?.type === 'tool_result')) return null;
  const human = record.origin ? record.origin.kind === 'human' : record.promptSource === 'sdk';
  const said = blocks.filter((block) => block?.type === 'text').map((block) => block.text);
  return {
    by: human ? 'human' : 'program',
    queued: record.promptSource === 'queued',
    text: typeof content === 'string' ? content : said.join('\n'),
  };
}

// A subagent writes its own transcript, beside a note of what kind of agent it is.
export function agentsOf(file) {
  const dir = path.join(file.replace(/\.jsonl$/, ''), 'subagents');
  return names(dir)
    .filter((name) => /^agent-.+\.jsonl$/.test(name))
    .sort()
    .map((name) => ({
      file: path.join(dir, name),
      meta: readJson(path.join(dir, name.replace(/\.jsonl$/, '.meta.json'))) ?? {},
    }));
}

// Requests Claude Code makes on its own, such as the one that compacts a conversation. What was
// sent, the prompt and the answer are records that name their parent: two requests can overlap.
export function modelCallsOf(file) {
  const sent = new Map();
  const calls = [];
  for (const record of recordsOf(path.join(file.replace(/\.jsonl$/, ''), MODEL_CALLS))) {
    const call = record.attachment?.type === 'model_call' ? record.attachment : null;
    const from = sent.get(record.parentUuid);
    const at = Date.parse(record.timestamp);
    if (call?.sent)
      sent.set(record.uuid, {
        model: call.sent.model ?? null,
        effort: call.sent.output_config?.effort ?? null,
      });
    else if (!call && from) sent.set(record.uuid, from);
    else if (call?.came?.usage && Number.isFinite(at))
      calls.push({
        id: call.came.requestId ?? record.uuid,
        at,
        source: call.source ?? null,
        model: from?.model ?? null,
        effort: from?.effort ?? null,
        usage: usageOf(call.came.usage),
      });
  }
  return calls;
}

function recordsOf(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    return lines.map(parse).filter((record) => record && typeof record === 'object');
  } catch {
    return [];
  }
}

// Without `results` the records of the user are not parsed: tool results are most of a file,
// and a report on tokens reads none of them.
export function readEvents(file, { results = true } = {}) {
  const buffer = fs.readFileSync(file);
  const events = [];
  for (let start = 0; start < buffer.length;) {
    let end = buffer.indexOf(NEWLINE, start);
    if (end < 0) end = buffer.length;
    const head = buffer.toString('latin1', start, Math.min(end, start + HEAD_CHARS));
    const kind = TYPE_FIRST.exec(head)?.[1];
    const unread = UNREAD.has(kind) || (!results && (kind === 'user' || USER_FIRST.test(head)));
    const event = unread ? null : reduce(parse(buffer.toString('utf8', start, end)));
    if (event) events.push(event);
    start = end + 1;
  }
  return events;
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function reduce(record) {
  if (!record || typeof record !== 'object') return null;
  if (record.type === 'permission-mode') return { type: 'mode', mode: record.permissionMode };
  if (record.type === 'cost-state') return cost(record);
  const at = Date.parse(record.timestamp);
  if (!Number.isFinite(at)) return null;
  const side = record.isSidechain === true;
  if (record.type === 'api-request')
    return { type: 'request', at, id: record.id, source: record.querySource ?? null };
  if (record.type === 'assistant') return assistant(record, at, side);
  if (record.type === 'user') return user(record, at, side);
  if (record.type === 'system') return system(record, at);
  if (record.type === 'attachment') return attachment(record.attachment ?? {}, at);
  return null;
}

// With the tokens Claude Code counted for each model and what it priced them at.
const cost = (record) => ({
  type: 'cost',
  apiMs: record.totalAPIDuration,
  toolMs: record.totalToolDuration,
  wallMs: record.totalDuration,
  usd: record.totalCostUSD,
  models: Object.entries(record.modelUsage ?? {})
    .filter(([, own]) => own && typeof own === 'object')
    .map(([model, own]) => ({
      model,
      usd: own.costUSD ?? 0,
      usage: {
        input: own.inputTokens ?? 0,
        output: own.outputTokens ?? 0,
        cacheRead: own.cacheReadInputTokens ?? 0,
        cacheWrite: own.cacheCreationInputTokens ?? 0,
        cacheWriteHour: own.cacheCreationEphemeral1hInputTokens ?? 0,
      },
    })),
});

// One record per content block; the blocks of one answer share `message.id`.
function assistant(record, at, side) {
  const message = record.message ?? {};
  const blocks = Array.isArray(message.content) ? message.content : [];
  const thinks = blocks.some((block) => block?.type === 'thinking');
  return {
    type: 'assistant',
    at,
    side,
    id: message.id ?? record.uuid,
    ref: record.requestRef ?? null,
    model: message.model ?? null,
    effort: record.effort ?? record.perTurnEffort ?? null,
    version: record.version ?? null,
    // Null is a thinking block whose duration was not recorded, which is not the same as none.
    thinkingMs: record.thinkingDurationMs ?? (thinks ? null : 0),
    error: record.isApiErrorMessage ? String(record.apiErrorStatus ?? 'error') : null,
    usage: usageOf(message.usage),
    calls: blocks.filter((block) => block?.type === 'tool_use').map(toolCall),
  };
}

// A cache write is priced by how long it is kept, so the part kept for an hour is told apart.
function usageOf(usage) {
  if (!usage) return null;
  return {
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    cacheWrite: usage.cache_creation_input_tokens ?? 0,
    cacheWriteHour: usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
  };
}

// Kept: what classifies a call and names it in the report. File contents and results are not.
function toolCall(block) {
  const input = block.input ?? {};
  const said = input.description ?? input.command ?? null;
  const file = said === null ? (input.file_path ?? null) : null;
  const line = String(said ?? file ?? input.pattern ?? '').split('\n')[0];
  return {
    id: block.id,
    name: block.name,
    command: typeof input.command === 'string' ? input.command : null,
    // A path is cut at its start: the report names a file by the last part of it.
    hint: file === null ? line.slice(0, HINT_CHARS) : line.slice(-HINT_CHARS),
  };
}

// A summary written by compaction carries the time of older messages, so it is left out.
function user(record, at, side) {
  if (record.isCompactSummary || record.isMeta) return null;
  const content = Array.isArray(record.message?.content) ? record.message.content : [];
  const ids = content
    .filter((block) => block?.type === 'tool_result')
    .map((block) => block.tool_use_id);
  if (ids.length)
    return { type: 'result', at, side, ids, by: record.permissionDecision?.source ?? null };
  return { type: 'prompt', at, side, from: record.origin?.kind ?? 'human' };
}

function system(record, at) {
  const meta = record.compactMetadata ?? {};
  if (record.subtype === 'compact_boundary')
    return { type: 'compact', at, ms: meta.durationMs ?? null, trigger: meta.trigger ?? null };
  if (record.subtype === 'stop_hook_summary')
    return { type: 'hooks', at, runs: (record.hookInfos ?? []).map(hookRun) };
  // A slash command is the user acting, like a prompt.
  if (record.subtype === 'local_command') return { type: 'prompt', at, side: false, from: 'human' };
  return null;
}

function attachment(attached, at) {
  if (attached.type === 'plan_mode_exit') return { type: 'approved', at };
  if (attached.type === 'hook_success') return { type: 'hooks', at, runs: [hookRun(attached)] };
  if (attached.type === 'queued_command' && attached.commandMode === 'task-notification')
    return { type: 'notice', at };
  return null;
}

const hookRun = ({ command, durationMs }) => ({ command: String(command ?? ''), ms: durationMs });
