// Linux shows processes and sockets as files under /proc. macOS has no such tree, and
// CLAUDE_KIT_NO_PROCFS=1 hides it on Linux so that the path macOS takes can be run there.
import fs from 'node:fs';

export const PROC = process.env.CLAUDE_KIT_NO_PROCFS ? '/dev/null/proc' : '/proc';

export const hasProc = () => fs.existsSync(`${PROC}/self`);
