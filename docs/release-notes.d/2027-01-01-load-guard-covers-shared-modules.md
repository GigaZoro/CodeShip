## 2027-01-01 — A landing script can load another shared module without a failed check

- Maintainers: the test that loads every landing script now covers all of `packages/shared/src`. A branch whose scripts load one more shared module no longer fails `check:changed` until someone adds it to a list.
