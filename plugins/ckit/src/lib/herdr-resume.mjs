// The command herdr runs to bring a Claude session back when its server starts again. herdr
// restores panes and their directories itself, and resumes an agent only with a reported command.
import { readJsonOrNull } from './config.mjs';
import { effortAtEnd } from './transcript.mjs';

export const RESUME_SOURCE = 'ckit:claude-resume';
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MAX_BYTES = 8192;
// herdr types the command into a shell with each word in apostrophes, and refuses these in one.
const REFUSED = /['\p{Cc}]/u;

// `claude --resume` restores the conversation, its model and plan mode. The config directory
// and the effort it does not, so the command carries them.
export function resumeArgv({ sessionId, configDir, effort }) {
  if (typeof sessionId !== 'string' || !/^\w[\w-]*$/.test(sessionId)) return null;
  const argv = [
    ...(configDir ? ['env', `CLAUDE_CONFIG_DIR=${configDir}`] : []),
    ...['claude', '--resume', sessionId],
    ...(EFFORTS.includes(effort) ? ['--effort', effort] : []),
  ];
  const text = argv.join(' ');
  return REFUSED.test(text) || Buffer.byteLength(text) > MAX_BYTES ? null : argv;
}

// True when herdr took the command. It takes one only for a pane where it sees Claude running,
// and forgets it when Claude exits there.
export function reportResume({ herdr, pane, input, seq, env = process.env }) {
  // A subagent runs at its own effort, and a headless run is not the session the pane shows.
  if (input.agent_id || env.CLAUDE_CODE_SESSION_ATTENDED === '0') return false;
  // A session that is new or was cleared has no conversation on disk before its first prompt.
  if (input.hook_event_name === 'SessionStart' && input.source !== 'resume') return false;
  const argv = resumeArgv({
    sessionId: input.session_id,
    configDir: env.CLAUDE_CONFIG_DIR,
    effort: input.effort?.level ?? effortAtEnd(input.transcript_path),
  });
  if (!argv) return false;
  const head = ['pane', 'report-agent-session', pane, '--source', RESUME_SOURCE];
  return herdr([...head, '--agent', 'claude', '--seq', String(seq), '--', ...argv]).ok;
}

// herdr shows the commands it holds nowhere but in the session file it restores from. Null
// when that file is missing or is not what herdr writes.
export function savedResumes(file) {
  try {
    const panes = readJsonOrNull(file).workspaces.flatMap((workspace) =>
      workspace.tabs.flatMap((tab) => Object.values(tab.panes)),
    );
    const resumed = panes.filter((pane) => pane?.agent_resume?.source === RESUME_SOURCE).length;
    return { panes: panes.length, resumed };
  } catch {
    return null;
  }
}
