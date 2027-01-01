## 2027-01-01 — Network recovery tests use the recovery the server plans

- Maintenance only, nothing changes in the app: the tests for messages that a lost connection kept from being sent now take their retry from the server's own recovery list, so they check only retries that can really happen.
- The testing guide says how to wait for work that starts on its own after an event.
