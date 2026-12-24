## 2026-12-18 — Windows tests no longer race the 30-second limit for starting a command

- Tests that run real Git and other commands no longer use the 30-second limit Windows gives a command to start, so a busy Windows runner (for example one installing an antivirus update and taking a shadow copy) can no longer fail them on that limit. Storage cleanup, task folder, rewind and worktree hand-off tests also stop using Git's 30-second default time limit. CodeShip itself keeps both limits.
