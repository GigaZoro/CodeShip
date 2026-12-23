## 2026-12-24 — A composer test no longer fails at random on a slow Windows runner

- Some message box tests pressed End or an arrow key right after focusing the editor. On a slow machine the editor could put the caret back where it was before it noticed the key, so the test failed and held up unrelated changes. Those tests now let the editor finish focusing first, and a new lint rule, `t3code/require-settled-editor-focus`, rejects a browser test that skips that step. No change to the app.
