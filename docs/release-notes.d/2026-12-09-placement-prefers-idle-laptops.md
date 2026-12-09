## 2026-12-09 — Autonomous starts go to idle laptops instead of the busy server

- Automatic placement compares each machine's taken implementation seats with its own seat limit, so an idle one-seat laptop now wins over a server holding a third of its nine seats. Placement used to divide by landing checkouts, which made the server look emptier.
- Auto launches and delegates inheriting Auto can now be placed on a linked machine that supports Auto and reports a usable account. The machine they are sent to picks its own account. If that machine has no account it may use for the project, the work starts on this machine instead.
- A one-machine scheduled task first goes to the online machine with the largest share of its seats free. The project's machine order breaks ties and still decides a contested claim. A machine that does not answer waits behind the ones that do.
