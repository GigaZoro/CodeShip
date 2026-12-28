## 2026-12-28 — The browser tab's dialog test no longer fails on slow machines

- The tests for questions a page asks in a streamed browser tab now use the app's real layout. Without it the question pushed the page apart, the tab reconnected, and the question was gone before a slow Windows machine could answer it. The app itself did not have this problem.
