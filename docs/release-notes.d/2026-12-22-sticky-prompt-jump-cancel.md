## 2026-12-22 — Timeline jumps cancel on keyboard and overlay-scrollbar scrolling

- Navigating away with keyboard scroll keys (including when focus moved to the page after clicking the sticky current-prompt header), an overlay scrollbar drag, or a timeline scroll command now cancels an in-flight row jump (or a non-following initial end scroll) immediately so finishing a turn keeps the visible reply anchored without shifting the viewport.
