## 2026-12-21 — Worktree setup survives a file held open during its install

- A worktree setup whose dependency install failed because another program, such as an antivirus scan on Windows, briefly held one of its package files open now installs once more instead of failing the delegate. The setup says it is installing again. Any other install failure still ends the setup at once with the installer's message, and a stopped setup never installs again.
