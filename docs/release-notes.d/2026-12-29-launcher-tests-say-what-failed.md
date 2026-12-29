## 2026-12-29 — Three tests of the Linux process helper no longer hide a failure

- The test that looks for files left open passed when it could not look at all. It now fails then.
- The test that ends a command which ignores the request to stop waited until its time limit when the command ended too early. It now fails at once and shows what the command had printed.
- The test that a command's own process has ended took any problem with looking for a yes. Now only a process that is gone counts.
