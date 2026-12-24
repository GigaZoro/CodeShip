## 2026-12-24 — The code check catches a folder link that breaks tests on Windows

- A test that linked a package's whole `node_modules` folder passed on macOS and Linux and failed on Windows, where the packages behind such a link cannot be found. This had happened three times, the last one while a finished change was being delivered. The code check now reports the line on any computer, before a Windows test runs.
