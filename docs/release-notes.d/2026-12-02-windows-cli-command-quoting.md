## 2026-12-02 — Cleaner suggested CLI commands on Windows

- Commands that `t3` prints for PowerShell, such as `t3 up --base-dir C:\Users\you\.t3`, no longer wrap flags and plain paths in quotes. Values with spaces or special characters stay quoted.
