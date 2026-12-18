## 2026-12-18 — A landed task's worktree is released after a rebase or fetch

- A queued worktree release no longer keeps a landed checkout because its rebase, amend or `git fetch` left older commits in its history. A commit counts as delivered once the durable ref holds a rebased or cherry-picked copy with the same author, author date, subject and changes (Git 2.39 or later), or the commit an amend or recommit made of it. Fetched commits count while a remote-tracking ref or the durable ref holds them or such a copy.
- The inspection limit now counts up to 4096 commits outside the durable ref, instead of 256 commits named anywhere in the checkout's history, so a long reflog alone no longer keeps it.
- A draft a reset or rebase dropped, an amendment a reset undid, a commit amended after it landed, fetched commits no ref or copy keeps, and fetched commits Git no longer has still keep the checkout.
