## 2026-12-18 — A landing whose chat ended leaves main's queue

- Maintainers: on macOS and Linux, `landing-turn.cjs land` now gives up within seconds once the process that started it has ended, such as the shell of a chat that closed. It leaves the check slot queue, stops its checks and leaves main's landing queue, then ends with `orphaned` without pushing or reporting a failure. Before, it held its place for hours while the landers behind it waited. A landing that already holds the turn still finishes its push.
