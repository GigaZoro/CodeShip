## 2026-12-16 — GitHub pull requests stay in your fork by default

- Adding an `upstream` remote no longer sends a pull request to the parent repository. CodeShip uses `origin` unless you select another remote with `gh repo set-default`. The server's `GH_REPO` environment variable no longer overrides your checkout's selection.
