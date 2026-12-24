## 2026-12-24 — A chat minimap test no longer fails at random on a slow Windows runner

- The test that scrolls up from the end of a chat and checks the minimap's Next turn button could swallow a scroll the chat still had to make. The chat then kept counting itself as at its end, the button stayed off, and the failure held up unrelated changes. The test now scrolls the way a reader does. No change to the app.
