## 2027-01-01 — A Git command starts again only when none of your programs ran

- When two Git processes work in one repository, CodeShip starts a command again that failed on what the other one was writing. Unless the command only reads, it now does so only with proof that Git had started none of your programs: no hook, filter, file system monitor, `ssh` command or credential helper. Their work is no longer done up to eleven times.
- A push, and the check of its hooks before you approve it, are read again when another Git was just replacing the repository's config. If the config stays unreadable, the push now stops with an error. Before, CodeShip took it for a repository without hooks.
- With `core.fsmonitor` on, a file system monitor that CodeShip's own Git command started no longer keeps a deleted file open and writes to it until the monitor ends.
- When filling a new worktree fails, the error quotes Git also on a server that runs in another language than English.
