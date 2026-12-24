## 2026-12-21 — Background commands catch pipeline failures

- A failing test piped to `tail` now fails the command in Bash, Git Bash, Zsh and versions of `sh` that support pipefail. Results and receipts show the shell and whether pipefail was on. Exit 141 includes a hint about readers such as `head` closing the pipe early. A passing check run this way counts as proof even when its output is piped.
- Retrying a finished command returns its result, and says so when its log has since been removed. Changing the shell requires a new request ID, and a refused reuse names what differs.
- A command's log file exists as soon as the command is recorded, so the path is readable while it waits and when it never starts. Command reports distinguish trimmed logs, unreadable logs and empty output. Working folder errors explain what went wrong, and branch conflicts remind agents to check who owns the branch before deleting it.
