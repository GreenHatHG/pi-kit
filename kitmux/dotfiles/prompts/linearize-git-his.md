---
description: Linearize git commit history into a single straight line without altering the code state or non-merge commit metadata.
---

My repository has merge commits (e.g., from git pull merges) that make the history look like a graph. I want the commit chain flattened into one straight line, but every commit's content, message, author, and author date must stay exactly the same — no squash, no message edits, no dropped commits.
