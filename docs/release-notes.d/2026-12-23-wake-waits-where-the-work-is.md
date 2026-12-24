## 2026-12-23 — A waiting chat wakes for the repository it works in

- A chat that sits in one project but works in another project's checkout could be woken while that other repository was full, only for its first command to be refused. It could also be held back by a red main in the project it merely starts from. Its automatic wakes now wait for the repositories its commands run in, start once there is room, and ignore a red main it adds no work to.
