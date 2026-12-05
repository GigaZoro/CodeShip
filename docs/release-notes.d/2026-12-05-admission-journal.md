## 2026-12-05 — Implementation admission decisions are kept long enough to compare

- Each server now writes one dated line per implementation admission decision to `repo-admission-decisions.ndjson` in its logs directory, with the free memory and check slots at that moment, and keeps over two weeks of them. Before, a busy server dropped the shadow decisions within days, before the seven-day comparison could read them.
- Maintainers read this file instead of the `repo.admission.decision` entries in the server log. Admission itself behaves as before.
