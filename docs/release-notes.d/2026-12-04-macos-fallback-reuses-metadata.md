## 2026-12-04 — macOS release fallback reuses the prepared Codex package

- When GitHub gives the macOS release no runner on its first image and the build switches to the other, it now reuses the prepared Codex metadata package instead of needing a second macOS runner to rebuild it.
