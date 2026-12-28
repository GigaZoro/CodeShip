## 2026-12-28 — Recovery checks stay fast on large histories

- The check that restarts chats after a usage limit again reads only the failures a limit caused. Since v2026.1228.8, this check and the ones for signed-out accounts, lost connections and account limits also read every failed tool call in the history.
