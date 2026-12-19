## 2026-12-19 — A stopping server spends its Usage save time only on saving

- The 10 seconds a stopping server gives to saving Usage history no longer go to removing unfinished saves from the Usage cache folder. A running server removes them right after one of its saves instead, so a slow folder cannot cost the history that save would keep.
