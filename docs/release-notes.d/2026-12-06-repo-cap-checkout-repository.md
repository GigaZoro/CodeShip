## 2026-12-06 — Repository slots follow the checkout a chat works in

- A chat now takes its repository slot in the repository its checkout belongs to, not the one its project names. A chat at a project's root that lands another repository counts under that repository, and a delegate started from a parent's worktree is checked against the parent's repository.
- A chat at a project's root that starts a command in another repository, such as its landing or check:changed, must first get a slot there, even while it still lands a different one. When that repository is full, the command is refused with the usual full-repository message instead of running over the limit. Retrying a command that already started gives back its task instead of that refusal.
- A chat in its own worktree keeps its slot in its own repository while it runs a check or landing in another one, so its own repository no longer looks free.
- A child chat that lands another repository than its landing chat's leads its own unit there and may land, instead of being told to leave the landing to its parent.
- Threads launched into an existing worktree, threads created next to a parent's worktree, and scheduled runs that continue a thread or start in an existing worktree are checked against the repository they will work in.
- A full repository now holds back only its own queued messages. Messages for a worktree of another repository in the same project, or for a clone of the same repository without its upstream remote, are no longer held behind it.
- A delegate started with the review, research, design, test or general role takes no repository slot. A delegate with no role still takes one. Switching a test or general delegate to implementation gives it a slot again.
