## 2027-01-01 — See which machines a scheduled task depends on

- Run `t3 schedule machines` to see, for each task that runs on one machine at a time, which machines may run or vote on it, which one it can't run without, and how often a machine that is off stops it. It only reads.
