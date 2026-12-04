#!/usr/bin/env node
// ckit hook: the entry of the session queue, before a shell or edit call and at the end of a
// turn. Built-ins only: a queue that cannot load holds no call back.
const HANDLER = new URL('./session-queue-handler.mjs', import.meta.url);

let input;
try {
  input = JSON.parse(await readStdin());
} catch {
  process.exit(0);
}

try {
  const { run } = await import(HANDLER.href);
  await run(input);
} catch {
  // The handler keeps a wait going by itself; what fails outside one lets the call through.
  process.exitCode = 0;
}

async function readStdin() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}
