#!/usr/bin/env node
// ckit hook: states the speed policy at SessionStart and to every subagent, and tells the user when
// effort, model or context do not fit the phase. It only informs: no decision, always exit 0.
import { fileURLToPath } from 'node:url';
import { defaultConfigDir, readSettings, settingsFile } from '../src/lib/claude-settings.mjs';
import { loadConfig } from '../src/lib/config.mjs';
import { readPolicyText } from '../src/lib/policy-text.mjs';
import { contextAtEnd } from '../src/lib/transcript.mjs';

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Cheapest first: a model to build with is named only to a session on a costlier one.
const MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
const bundled = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url));

try {
  const input = JSON.parse(await readStdin());
  const settings = loadConfig().speedPolicy ?? {};
  const output = settings.enabled === false ? null : respond(input, settings);
  if (output) process.stdout.write(output);
} catch {
  // Unreadable input or config: say nothing rather than stand in the way of a prompt or a tool.
}

function respond(input, settings) {
  switch (input?.hook_event_name) {
    case 'SessionStart':
      return sessionText(settings);
    case 'SubagentStart':
      return agentText();
    case 'PreToolUse':
      return message([planningNote(input, settings), clearNote(input, settings)]);
    case 'PostToolUse':
      return message([approvedNote(input, settings), modelNote(input, settings)]);
    default:
      return null;
  }
}

function known(values, value) {
  return values.includes(value) ? value : null;
}

function sessionText(settings) {
  const text = readPolicyText(bundled('speed-policy.md'));
  if (!text) return null;
  const planEffort = known(LEVELS, settings.planEffort);
  const exploreModel = known(MODELS, settings.exploreModel);
  const plans = planEffort
    ? `\n- The user plans at effort ${planEffort} (speedPolicy.planEffort): start every Plan agent with effort "${planEffort}". Other agents keep their default effort.`
    : '';
  const searches = exploreModel
    ? `\n- The user runs searches on ${exploreModel} (speedPolicy.exploreModel): start every Explore agent with model "${exploreModel}". Other agents keep their model.`
    : '';
  return `${text}${plans}${searches}\n`;
}

function agentText() {
  const text = readPolicyText(bundled('speed-policy-agent.md'));
  if (!text) return null;
  const hookSpecificOutput = { hookEventName: 'SubagentStart', additionalContext: text };
  return JSON.stringify({ hookSpecificOutput });
}

// PostToolUse of ExitPlanMode runs only for a plan the user approved.
function approvedNote(input, settings) {
  if (settings.effortNote === false || input.tool_name !== 'ExitPlanMode') return null;
  if (effortOf(input) !== 'max') return null;
  return 'ckit: the plan was approved at effort max. Building it rarely needs max: /effort xhigh takes effect at once, and /effort max brings it back before the next plan. (speedPolicy.effortNote: false turns this note off.)';
}

// A switch of model writes the cache of the whole conversation again, so the note says it.
function modelNote(input, settings) {
  const build = known(MODELS, settings.buildModel);
  if (!build || input.tool_name !== 'ExitPlanMode' || input.agent_id) return null;
  const runs = familyOf(contextAtEnd(input.transcript_path)?.model);
  if (!costsMore(runs, build)) return null;
  return `ckit: the plan was approved on ${runs}. /model ${build} builds it for less; the next request then reads the whole conversation again, once. (speedPolicy.buildModel: null turns this note off.)`;
}

function familyOf(model) {
  return MODELS.find((name) => String(model ?? '').includes(name)) ?? null;
}

function costsMore(runs, build) {
  return build !== null && MODELS.indexOf(runs) > MODELS.indexOf(build);
}

// Claude Code gives the effort to the hooks of a tool call and not to the prompt hook, so the note
// comes with a question or with the plan: the moments the user looks at the screen.
function planningNote(input, settings) {
  const planEffort = known(LEVELS, settings.planEffort);
  const level = LEVELS.indexOf(effortOf(input));
  if (!planEffort || input.permission_mode !== 'plan' || level < 0) return null;
  if (level >= LEVELS.indexOf(planEffort)) return null;
  const below = `effort ${LEVELS[level]}, below the ${planEffort} you chose for planning (speedPolicy.planEffort)`;
  const fix = `/effort ${planEffort} takes effect at once`;
  if (input.tool_name === 'AskUserQuestion') return `ckit: planning at ${below}. ${fix}.`;
  if (input.tool_name !== 'ExitPlanMode') return null;
  return `ckit: this plan was written at ${below}. ${fix}: keep planning to have the plan checked again.`;
}

// The context is cleared in the approval dialog, so this note comes with the plan, not after it.
function clearNote(input, settings) {
  const limit = settings.clearContextTokens;
  if (!Number.isInteger(limit) || limit <= 0 || input.tool_name !== 'ExitPlanMode') return null;
  if (input.agent_id || input.permission_mode !== 'plan') return null;
  const end = contextAtEnd(input.transcript_path);
  if (!end || end.tokens < limit) return null;
  const build = known(MODELS, settings.buildModel);
  const steps = [
    settings.effortNote !== false && effortOf(input) === 'max' ? '/effort xhigh' : null,
    costsMore(familyOf(end.model), build) ? `/model ${build}` : null,
  ].filter(Boolean);
  const offered = clearOffered()
    ? ''
    : ' The dialog offers it once "showClearContextOnPlanAccept": true is in settings.json.';
  const after = steps.length ? ` After approving: ${steps.join(', ')}.` : '';
  return `ckit: this conversation holds ${Math.round(end.tokens / 1000)}K tokens, and every step of the build reads them again. "Clear context" in the approval dialog starts the build from the plan alone.${offered}${after}`;
}

// Only the user's own settings file is read. Where a project switches the option on instead,
// the note says one sentence too many.
function clearOffered() {
  try {
    const { data } = readSettings(settingsFile(defaultConfigDir()));
    return data.showClearContextOnPlanAccept === true;
  } catch {
    return false;
  }
}

// The effort is the user's to change in the main session only; a subagent gets no note.
function effortOf(input) {
  return input.agent_id ? null : (input.effort?.level ?? null);
}

// A systemMessage is shown to the user and is not added to what the model reads.
function message(notes) {
  const text = notes.filter(Boolean).join('\n');
  return text ? JSON.stringify({ systemMessage: text }) : null;
}

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}
