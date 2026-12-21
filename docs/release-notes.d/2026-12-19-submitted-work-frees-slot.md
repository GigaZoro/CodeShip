## 2026-12-19 — Chats whose change waits in a pull request free their implementation slot

- A chat whose pushed, clean work is the head of a watched, open pull request into the default branch no longer keeps a repository slot or machine seat while it waits to merge, so new work can start. It counts again once it starts a turn, gets new local changes or commits, or its pull request is sent back, fails a check or conflicts. At most the repository's cap of such chats are released; `T3CODE_SUBMITTED_RELEASE_LIMIT` changes that limit.
