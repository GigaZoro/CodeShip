## 2026-12-03 — Auto brief no longer lists two models under one name

- Auto's coordinator brief now lists each native model once: when two Claude models share an alias (such as Fable 5.1 and 5.2 under "fable"), only the first is listed, so the coordinator can no longer pick the wrong one.
- Maintainers: a roster check in the provider tests fails when a current catalog model has no launch alias or shares one with another.
