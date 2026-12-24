## 2026-12-23 — The upgrade test waits for the server's decision about a stopped chat

- Maintainers: after a crash, the upgrade test checks that a stopped turn does not start again. It looked as soon as another chat had finished, so a server that resumed the stopped turn later would have passed. It now waits until the server has decided about that chat, and other tests can use the same wait.
