## 2026-12-07 — A queued landing also stops on a migration conflict it cannot renumber

- A landing that waits for main's landing turn now ends at once when main takes a migration and the branch's commit changes the migration registry by more than appending to it, so the lander could not renumber it. A branch that only appends keeps its place and is renumbered as before.
