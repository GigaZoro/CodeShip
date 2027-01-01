## 2027-01-01 — A changed server file now runs the test that guards its clean-up

- `main` failed a server test that checks who waits when a background task closes what it holds.
  The check before landing had not run that test, because it reads the server's source files while it runs and did not say so.
  It now names them, so a change to any of them runs it, also to a file whose name starts with a dot. (AB#24282, AB#24778)
