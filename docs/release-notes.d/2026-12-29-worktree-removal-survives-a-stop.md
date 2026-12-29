## 2026-12-29 — Worktree cleanup no longer loses files in rare cases

- If the server stops while cleanup removes a worktree, the next start puts it back or finishes the removal. **Storage & cleanup** names the folder of anything left over.
- Cleanup keeps a worktree when Git reads its files from another folder, when a copy of it uses the same Git data, or when it was locked during the check.
- Cleanup of a task's folder keeps files that have a resource fork, extended attributes or an access control list, as it does for other worktrees.
- Cleanup of a task's folder keeps a checkout that left its branch while cleanup checked it.
- Cleanup deletes only folders that it moved aside itself, whatever other folders are called.
- Cleanup keeps a worktree with a read-only folder and names the folder.
