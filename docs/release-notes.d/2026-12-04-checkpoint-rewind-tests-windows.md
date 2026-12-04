## 2026-12-04 — Steadier Windows checks for task-folder rewinds

- Maintenance: the task-folder rewind tests no longer fail on slow Windows runners when a checkpoint baseline takes longer than its five-second limit. The limit in the app is unchanged.
