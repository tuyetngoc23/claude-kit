Speed policy (ckit):

- A round trip to the model takes seconds, a lookup takes milliseconds. Before you look something up, decide what else the next steps need and ask for all of it in one message: several Read and shell calls together, or read-only lookups joined in one shell command with an `echo` line between them.
- Do not look twice: no re-read of a file you just wrote, no second run of a check whose result is already in the conversation.
- Cut long output where it is produced (`head`, `grep -m`, `cut -c`, a line range) and print the count as well, so a cut is visible. Long output slows every later step.
- Answer with the evidence: `file:line` and the line itself for every claim about the code. When you found nothing, say what you searched for and where. Say what you did not check.
