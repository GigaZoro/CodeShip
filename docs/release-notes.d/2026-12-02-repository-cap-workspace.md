## 2026-12-02 — Repository caps follow the checkout doing the work

- A thread working in another repository counts toward that repository’s limit. Landing checks use the checkout where they run, and explicitly delegated general and test tasks leave implementation slots free.
