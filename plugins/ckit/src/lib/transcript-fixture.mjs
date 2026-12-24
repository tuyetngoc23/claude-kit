// Records as Claude Code writes them into a transcript, for the tests that read one. The keys
// keep Claude Code's order: a record of the user names its prompt id and type before its message.
import fs from 'node:fs';
import path from 'node:path';

export const user = (promptId, content, extra = {}) => ({
  parentUuid: 'u0',
  isSidechain: false,
  ...(promptId ? { promptId } : {}),
  type: 'user',
  message: { role: 'user', content },
  ...extra,
});

// A message of the user: 'typed' while Claude was idle, 'queued' while it worked.
export const typed = (promptId, text, promptSource = 'typed') =>
  user(promptId, text, { origin: { kind: 'human' }, promptSource });
export const queued = (promptId, text) => typed(promptId, text, 'queued');

// The prompt of a turn that a program starts, such as a background task that finished.
export const notified = (promptId, kind = 'task-notification') =>
  user(promptId, `<${kind}>done</${kind}>`, { origin: { kind }, promptSource: 'system' });

export const toolResult = (promptId, content = 'ok') =>
  user(promptId, [{ tool_use_id: 'toolu_01', type: 'tool_result', content }]);

export const interrupted = (promptId) =>
  user(promptId, [{ type: 'text', text: '[Request interrupted by user]' }]);

// What a slash command leaves behind: a record of the user that is no prompt.
export const aside = (promptId) =>
  user(promptId, '<local-command-caveat>Caveat: not a message.</local-command-caveat>', {
    isMeta: true,
  });

// Not a record of the user: it only moves the ones before it away from the end of the file.
export const filler = (bytes) => ({
  type: 'attachment',
  attachment: { content: 'x'.repeat(bytes) },
});

export const derivedFrom = (...sessions) => ({
  type: 'derived-from',
  v: 1,
  sessions: sessions.map(([id, via]) => ({ type: 'claude_code_session', id, via })),
});

export const planPrompt = (plan = '# Plan\n\nFix the footer.') =>
  user(null, `Implement the following plan:\n\n${plan}`, {
    origin: { kind: 'auto-continuation' },
    planContent: plan,
  });

// How a session begins that Claude Code opened with an approved plan after a clear,
export const planHead = (from, plan) => [
  { type: 'mode', mode: 'normal' },
  derivedFrom([from, 'clear']),
  planPrompt(plan),
];

// and how one begins that the user cleared by hand.
export const clearHead = (from) => [
  { type: 'mode', mode: 'normal' },
  derivedFrom([from, 'clear']),
  aside(null),
];

// What Claude Code keeps of a request it makes on its own, such as a compaction: what it sent,
// the prompt and what came back, each record the child of the one before.
export function modelCall(key, timestamp, came, sent = {}) {
  const record = (uuid, parentUuid, own) => ({
    parentUuid,
    isSidechain: true,
    agentId: 'model-calls',
    ...own,
    uuid,
    timestamp,
  });
  const attached = (part) => ({
    attachment: { type: 'model_call', source: 'compact', ...part },
    type: 'attachment',
  });
  const request = { model: 'claude-opus-5-6', output_config: { effort: 'max' }, ...sent };
  const prompt = { role: 'user', content: 'Summarize the conversation.' };
  return [
    record(`${key}-sent`, null, attached({ sent: request })),
    record(`${key}-prompt`, `${key}-sent`, { type: 'user', message: prompt, isMeta: true }),
    record(`${key}-came`, `${key}-prompt`, attached({ came })),
  ];
}

// The answer to such a request; `usage` as the API names the token counts.
export const answered = (requestId, usage) => ({
  requestId,
  isAborted: false,
  isAnswered: true,
  stop_reason: 'end_turn',
  usage,
});

export function writeTranscript(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = records.map((record) =>
    typeof record === 'string' ? record : JSON.stringify(record),
  );
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
}
