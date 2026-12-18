## 2026-12-18 — The Windows PowerShell installer repairs a damaged install

- Running `irm https://t3.codes/install.ps1 | iex` again now reinstalls a version whose install was left half done (a folder or an empty file where its completion record belongs). Before, the installer stopped with an error and the version stayed broken.
- The installer also works when `T3CODE_HOME` is a relative path and you have changed folders in PowerShell. Before, it could fail at the end, while setting up the `t3` command.
