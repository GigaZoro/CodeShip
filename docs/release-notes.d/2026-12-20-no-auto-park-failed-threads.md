## 2026-12-20 — Auto-park skips unfinished chats and preserves armed usage-limit recovery

- Idle worktree auto-parking only parks `idle` and `completed` chats with no failed rollback, enforced in both the settlement sweep and the auto-settle commit guard, so failed, interrupted, cancelled, queued, and rolled-back chats stay active for recovery.
- Automatic settlement now also leaves failed chats with armed usage-limit auto-resume (`limitRecovery.autoResume`) active instead of settling them and clearing their scheduled resume.
