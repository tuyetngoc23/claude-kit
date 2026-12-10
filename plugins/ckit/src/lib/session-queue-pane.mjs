// The label on the herdr pane of a session whose call waits in the session queue. Decoration:
// whatever goes wrong here stays here.
const SOURCE = 'ckit:claude-queue';
const STATES = ['working', 'blocked'];

export const inPane = (env = process.env) => env.HERDR_ENV === '1' && Boolean(env.HERDR_PANE_ID);

// True where a label would show: in a herdr pane, on a machine that took ckit's herdr profile.
export async function showsLabels(env = process.env) {
  try {
    return inPane(env) && (await import('./herdr-profile.mjs')).profileApplied();
  } catch {
    return false;
  }
}

// `names`: the sessions in the way, the first one shown; none takes the label off. True when
// herdr took the report.
export async function paneLabel(names = [], env = process.env) {
  try {
    if (!(await showsLabels(env))) return false;
    const kit = await import('./herdr-profile.mjs');
    const more = names.length > 1 ? ` +${names.length - 1}` : '';
    const text = `⏳ queue · ${names[0]}${more}`;
    const labels = names.length
      ? STATES.flatMap((state) => ['--state-label', `${state}=${text}`])
      : ['--clear-state-labels'];
    const head = ['pane', 'report-metadata', env.HERDR_PANE_ID, '--source', SOURCE];
    // herdr drops a report whose --seq is not above the last one of its source.
    return kit.herdr([...head, '--agent', 'claude', '--seq', String(Date.now()), ...labels], env)
      .ok;
  } catch {
    return false;
  }
}
