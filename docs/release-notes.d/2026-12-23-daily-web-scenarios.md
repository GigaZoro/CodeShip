## 2026-12-23 — Every web scenario runs once a day

- Maintainers: the fork now runs all of its browser scenarios daily on GitHub, so a change that breaks one shows up within a day instead of when someone next runs that scenario by hand.
- Maintainers: the scenario for a `/compact` queued during a turn works again. It now queues the command as a person, because "Send now" is only offered for messages a person queued.
- Maintainers: every browser scenario that had fallen behind the app follows it again. Each step several of them share, such as adding a machine or opening the commit dialog, is now written once, so the next interface change is one repair.
