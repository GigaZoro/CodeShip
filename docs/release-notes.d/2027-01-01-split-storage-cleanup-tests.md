## 2027-01-01 — The storage cleanup tests run in parts that fit a Windows job

- Maintainers: the storage cleanup tests were one file that took 67 minutes on Windows, longer than the 45 minutes a server job of the Windows suite may run. They are now 14 files named `storageCleanup.<area>.test.ts`, each about 7 minutes or less, with the same tests and shared fixtures in `storageCleanup.testkit.ts`.
- Maintainers: a new check fails when a single server test file needs more Windows time than one job can give it, so the next file that grows too large is split before the suite times out.
