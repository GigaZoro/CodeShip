## 2026-12-19 — Every PowerShell script CodeShip writes on Windows reads as UTF-8

- The Visual Studio debugger script now starts with the UTF-8 marker that Windows PowerShell 5.1 needs, as a background command's script already did. Every PowerShell script the server writes now goes through one writer that adds the marker, and a lint check rejects any other way of writing one. A future script that holds a folder name or other text outside English can no longer have it garbled.
