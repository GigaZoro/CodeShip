## 2027-01-01 — Server tests no longer run again after every commit

- Maintainers: opening a database in a server test no longer asks Git for this checkout’s build. `check:changed` can replay a server test group after a commit that changes none of the files the group read.
- A server that records the commit of the shared agent configuration reads only that repository.
