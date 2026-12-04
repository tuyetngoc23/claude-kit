Speed policy (ckit):

- A round trip to the model takes seconds, a lookup takes milliseconds. Before you look something up, decide what else the next steps need and ask for all of it in one message: several Read and shell calls together, or read-only lookups joined in one shell command with an `echo` line between them.
- Do not look twice: no re-read of a file you just wrote, no second run of a check whose result is already in the conversation.
- Cut long output where it is produced (`head`, `grep -m`, `cut -c`, a line range) and print the count as well, so a cut is visible. Long output slows every later step.
- An exact lookup (a known file, one symbol) is faster done yourself. A sweep over many files or an open question goes to search agents: start them in one message, one narrow question each, and say what the answer must contain (`file:line` and the line). Read the lines they cite before you rely on them; "not found" only means their search found nothing.
- A plan whose parts touch separate files can be built by agents side by side: see /ckit:split-work. Tests, builds and type-checks run once, on the combined result.
- `ckit timing` shows where the time of a session went, `ckit usage` where the tokens went.
