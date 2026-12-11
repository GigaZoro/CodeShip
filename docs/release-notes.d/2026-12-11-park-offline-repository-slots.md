## 2026-12-11 — Repository slots on offline machines

- When a linked machine misses a capacity check, its repository slots are parked if its last successful answer is at least ten minutes old. This can happen on the first missed check. New work can use the slots. Capacity reports and refusals show parked threads and the age of the answer. Returning work counts again and keeps running even if the repository temporarily exceeds its limit.
