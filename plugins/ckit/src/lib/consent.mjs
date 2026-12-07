// The ckit commands that change the user's own settings, delete their files or write to git.
// The session guard asks before each of them; this is the one place that knows which those are.
import { cacheCall, cacheVerdict } from './cache-call.mjs';
import { herdrCall, herdrVerdict } from './herdr-profile.mjs';
import { modelCall, modelVerdict } from './model-presets.mjs';
import { queueCall, queueVerdict } from './session-queue-call.mjs';
import { stageCall, stageVerdict } from './stage-call.mjs';

const VERDICTS = {
  cache: (words) => cacheVerdict(cacheCall(words)),
  model: (words) => modelVerdict(modelCall(words)),
  herdr: (words) => herdrVerdict(herdrCall(words)),
  queue: (words) => queueVerdict(queueCall(words)),
  stage: (words, state) => stageVerdict(stageCall(words), state),
};

// `words` are the shell words after the subcommand, `state` what the policy knows about the
// command line; null means the call needs no consent.
export function consentVerdict(sub, words, state) {
  return Object.hasOwn(VERDICTS, sub) ? VERDICTS[sub](words, state) : null;
}
