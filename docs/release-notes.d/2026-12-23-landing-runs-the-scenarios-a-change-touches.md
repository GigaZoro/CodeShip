## 2026-12-23 — Maintenance: a change now runs the app walkthroughs it can break before it lands

- Maintainers: `vp run check:changed` runs each web scenario a change adds or edits. It also runs up to ten in all that use a shared step the change edits, or that look for a label the change adds to the app. Before this, such a scenario could stay broken on `main` until the next daily run. On Windows it names these scenarios and leaves them to the daily run (AB#17679).
- Maintainers: the check for labels a change removes now also covers the steps scenarios share.
