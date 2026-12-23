## 2026-12-23 — A release no longer fails on one refused request to GitHub

- When GitHub answered the request that publishes a release with a server error, the whole release failed, even though every installer was built and signed. If a newer change had already landed, nothing tried that release again. Publishing now waits two minutes and tries once more in the same run. The second try looks for what the first one left behind and completes it instead of making another release.
- The action that publishes releases is now pinned to one exact version, so an update to it cannot change how releases are published without a change here.
