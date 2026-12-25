## 2026-12-25 — Setting up a worktree on Windows installs the dependencies once

- On Windows, setting up a new CodeShip worktree always installed the dependencies twice: the first copy was thrown away without a word, because pnpm records full paths there and the setup would not move them. On a busy computer that could take more than 30 minutes, and the chat failed with "Worktree setup timed out". The setup now moves those paths and keeps the first install.
- When the setup can't use its first copy, it now says why before it installs again.
- The last check of the installed files stops while the setup still has time to finish, so it can no longer make the setup time out.
