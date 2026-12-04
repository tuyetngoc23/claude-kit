// The ckit commands that change the user's own settings or delete their files. The session
// guard asks before each of them; this is the one place that knows which commands those are.
import { cacheCall, cacheVerdict } from './cache-call.mjs';
import { herdrCall, herdrVerdict } from './herdr-profile.mjs';
import { modelCall, modelVerdict } from './model-presets.mjs';
import { queueCall, queueVerdict } from './session-queue-call.mjs';

const VERDICTS = {
  cache: (words) => cacheVerdict(cacheCall(words)),
  model: (words) => modelVerdict(modelCall(words)),
  herdr: (words) => herdrVerdict(herdrCall(words)),
  queue: (words) => queueVerdict(queueCall(words)),
};

// `words` are the shell words after the subcommand; null means the call needs no consent.
export function consentVerdict(sub, words) {
  return Object.hasOwn(VERDICTS, sub) ? VERDICTS[sub](words) : null;
}
