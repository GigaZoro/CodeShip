## 2026-12-23 — A release no longer fails on one refused request to GitHub

- When GitHub answered the request that publishes a release with a server error, the whole release failed, even though every installer was built and signed. If a newer change had already landed, nothing tried that release again. Publishing now waits two minutes and tries once more in the same run, and a try that hangs is ended in time for the second one.
- A release that is already public is never published again, so its downloads stay available when GitHub reports an error after publishing it.
- The other requests that number a release, write its notes and carry the Mac update feed are now repeated for about two minutes. If GitHub refuses to start the Mac build, the release still goes out and the build starts on schedule.
- The action that publishes releases is now pinned to one exact version, so an update to it cannot change how releases are published without a change here.
