## 2026-12-23 — Finished chats settle after later work changes the same lines

- A chat whose commits reached the default branch by rebase or cherry-pick no longer counts as unmerged when a later commit edits, moves or deletes the same work. It can settle, and it stops holding a repository slot that other chats wait for.
- This needs each commit to have arrived on its own and unchanged. Commits that were squashed, or changed to resolve a conflict, can still count as unmerged after such a change.
- A commit that landed and that `git revert` then took back counts as unmerged until it lands again, and so does one the default branch holds only with other indentation.
- Worktree cleanup is as careful as before: it removes a worktree for landed work only while the default branch still holds that work.
