## 2026-12-23 — Maintenance: a change now runs the app walkthroughs it can break before it lands

- Maintainers: `vp run check:changed` runs each web scenario a change adds or edits, and those that name a label the change adds to the screen again. Before this, such a scenario could stay broken on `main` until the next daily run (AB#17679).
