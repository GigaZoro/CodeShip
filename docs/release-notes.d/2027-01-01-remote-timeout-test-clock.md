## 2027-01-01 — The Git remote-timeout test no longer fails now and then

- Maintainers: the test of a remote that never answers moved its clock past the remote call's own limit, which at times also ran out the limit of the local Git read after it. It now stops exactly at the limit.
