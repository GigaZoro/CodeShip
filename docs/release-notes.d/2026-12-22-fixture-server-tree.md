## 2026-12-22 — The test server fixture cleans up after itself on Windows

- The fixture that starts a scratch server for mobile runs and for the Windows checks now ends what that server left running before its folder is removed. Before, it stopped only the server, and on Windows a helper process that was still running could keep the folder from being removed.
