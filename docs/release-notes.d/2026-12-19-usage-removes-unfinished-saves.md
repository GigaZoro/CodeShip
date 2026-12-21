## 2026-12-19 — Usage removes the files of saves that never finished

- When the server stopped partway through saving Usage history (a crash, power loss or kill), the unfinished save stayed in the Usage cache folder for good. One save can be tens of megabytes. Usage now removes an unfinished save once it has gone a day without changing. A save that another running server is still writing is never removed.
