## 2026-12-23 — Finished chats settle after later work changes the same lines

- A chat whose commits reached the default branch by rebase or cherry-pick no longer counts as unmerged when a later commit changes the same lines. It can settle, and it stops holding a repository slot that other chats wait for.
- A commit that landed and that `git revert` then took back still counts as unmerged, and so does one the default branch holds only with other indentation.
- Worktree cleanup is as careful as before: it removes a worktree for landed work only while the default branch still holds that work.
