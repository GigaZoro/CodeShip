## 2026-12-05 — Maintenance: reliable checkpoint cleanup checks

- Maintainers: the storage cleanup test checks that deleted chats lose their checkpoint refs even when unrelated history fills more than a megabyte of Git output.
