## 2026-12-22 — Timeline jumps cancel on keyboard and overlay-scrollbar scrolling

- Navigating away with keyboard scroll keys (including when focus moved to the page after clicking the sticky current-prompt header), an overlay scrollbar drag, or a timeline scroll command now cancels an in-flight row jump immediately, so finishing a turn keeps the visible reply in place.
- While the pointer rests on an embedded page, a row jump or a new turn scrolling into place no longer counts its own last scroll as yours, so the timeline keeps following a streaming reply.
