## 2026-12-06 — Repository slots follow the checkout a chat works in

- A chat now takes its repository slot in the repository its checkout belongs to, not the one its project names. A chat at a project's root that lands another repository counts under that repository, and a delegate started from a parent's worktree is checked against the parent's repository.
- A chat in its own worktree keeps its repository's slot while it runs a check or landing in another repository, so the other repository no longer looks free.
- A delegate started with the review, research, design, test or general role takes no repository slot. A delegate with no role still takes one. Switching a test or general delegate to implementation gives it a slot again.
