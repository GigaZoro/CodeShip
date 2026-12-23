## 2026-12-23 — A web browser test that does not load says which script failed and why

- When a script of the web browser tests did not load, the run named only the test file and "Failed to fetch dynamically imported module". It now also prints the address of the script that failed, the network error or HTTP status, and what the server answers when asked for it again, so the cause of such a failure can be found from its log.
