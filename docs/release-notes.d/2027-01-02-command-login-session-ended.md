## 2027-01-02 — A command broken by a Mac logout says so

- When a Mac's login session ends, commands a thread left running keep going, but account lookups, DNS and sign-ins stop working in them. A command that fails this way now reports that the login session ended and that its result says nothing about the code. Before, it was reported as a plain failure.
