---
name: code-comments
description: Rules for writing comments in source code — English only, at most 2 lines, and only for what the code itself cannot show (the why, not the what). Use whenever writing or editing code in any language, before adding any comment, docstring or inline note.
---

# Writing code comments

## The three hard rules

1. **English only.** Always, in every file, regardless of the language of the
   conversation, the repository, the identifiers, or the user's own messages. If the
   discussion is in another language, the comment is still written in English.
2. **Two lines maximum.** Per comment, including a block comment. If it does not fit, the
   code needs a better name or a smaller function — or the explanation belongs in a commit
   message, an issue, or a design doc, not here.
3. **Only what the code cannot say.** The code already states _what_ it does. A comment
   earns its place by supplying what is not in the syntax: why this, why here, why not the
   obvious alternative.

## Default to no comment

Most code needs none. A precise name, a small function and an early return explain more
reliably than a sentence, and they cannot go stale. Reach for a comment only after the
code itself has been made as clear as it can be — never as a routine accompaniment to
writing a block.

Do not add a comment merely to show work, to mark a section, or to summarise a function
that reads plainly.

## What does earn a comment

- **A non-obvious why** — the reason a correct-but-surprising choice was made.
- **An external constraint** — an API quirk, a protocol requirement, a browser or runtime
  bug the code is shaped around.
- **A deliberate deviation** — where the code breaks a convention on purpose, so the next
  reader does not "fix" it.
- **A subtle invariant** — an ordering requirement, a lock, a cache that must be warmed,
  something that must run before something else.
- **A trade-off taken knowingly** — a slower path chosen for safety, a duplicate kept to
  avoid a cycle.
- **A security-relevant subtlety** — why a value is escaped, trusted, or deliberately not.

## Write / don't write

| Don't — restates the code          | Do — supplies the missing reason                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `// Loop through the users`        | `// Sequential on purpose: the API rejects concurrent writes to one account.`                          |
| `// Set the timeout to 3000`       | `// 3s: the upstream gateway drops the connection at 5s, so fail first and retry.`                     |
| `// Calculate the date 3 days ago` | `// Keep 3 days; the audit export runs weekly and reads from this window.`                             |
| `// Send the email`                | `// Fire and forget: a mail outage must not fail the signup request.`                                  |
| `// Check if the user is an admin` | `// Admins bypass the quota; the check is here, not in the service, so the cron path stays unlimited.` |
| `// Catch the error`               | `// A missing record is expected on first run — anything else must surface.`                           |

## Never write

- Commented-out code. Delete it; version control remembers.
- Section banners (`// ===== HELPERS =====`) and decorative dividers.
- Changelog, author, date or ticket-history notes inside the source.
- A bare `// TODO` or `// FIXME` with no explanation of what and why.
- A restatement of the signature — the parameters and return type are already declared.
- A prose translation of the next line into English.

## Scope: touch only what you change

Apply these rules to comments **you write in new or edited code**.

Do not rewrite or delete pre-existing comments on lines the current change does not touch,
even when they break these rules — an unrelated cleanup buried in a feature diff makes the
change harder to review. Two exceptions:

- A pre-existing comment that the change makes **factually wrong** must be corrected or
  removed; leaving a lie behind is worse than an untidy diff.
- The user explicitly asks for a comment cleanup pass.

## Match the file

Use the comment syntax and placement the file already uses (`//`, `#`, `--`, `/* */`,
docstring), and match the surrounding density — a file with almost no comments should not
suddenly acquire them.

Where a project convention requires structured API documentation (JSDoc, docstrings, doc
comments on public symbols), follow that convention. The two-line limit then applies to
the prose description; parameter, return and throws tags are not counted against it, and
they should still not restate what the types already declare.
