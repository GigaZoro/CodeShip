## 2026-12-05 — Reviews skip changes that were already reviewed

- A delegated review of a change that is unchanged, or only rebased over files it does not touch or import, starts no new reviewer and no new round.
- A later review round is told to look only at what changed since the reviewed commit.
