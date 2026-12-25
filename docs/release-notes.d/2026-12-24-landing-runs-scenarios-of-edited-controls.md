## 2026-12-24 — A changed button is tested before it lands

- The Refresh button on an issue stays focused while it works, since an earlier change, and two daily app tests still looked for the old state, so the daily run failed. Both tests now check the state people and screen readers get.
- The check before landing now also runs the app tests that use a control, such as a button, whose behavior a change edits. Before, it ran them only when a change added a label, so a mismatch like this one showed up a day later.
