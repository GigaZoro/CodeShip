## 2027-01-01 — A busy PC no longer fails the eval test of a scenario's date

- Maintainers: the test that checks a scenario's date in an eval prompt now builds the prompt itself instead of starting the eval runner twice. On a busy Windows PC each start took 80 seconds or more and could fail `check:changed`.
