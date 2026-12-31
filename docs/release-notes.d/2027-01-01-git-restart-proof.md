## 2027-01-01 — A Git command starts again only when no hook ran

- When two Git processes work in one repository, CodeShip starts a command again that failed on what the other one was writing. It now does so only with proof that none of your hooks, filters or file system monitors had run, so their work is no longer done up to eleven times.
- A push, and the check of its hooks before you approve it, are read again when another Git was just replacing the repository's config.
- When filling a new worktree fails, the error quotes Git also on a server that runs in another language than English.
