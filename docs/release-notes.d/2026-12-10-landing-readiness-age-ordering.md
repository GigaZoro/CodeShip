## 2026-12-10 — Changes waiting to land no longer refuse new starts

- Two finished changes waiting to land no longer refuse an implementation start with `landing_buffer_full`: one stale pull request could stop every agent start in its repository. Starts are now refused only for a full machine or red checks on main.
- A change counts as waiting to land only when it is ready and not landed yet: an open, non-draft pull request without requested changes or failing checks, or a finished review whose change no merged pull request or successful landing turn has landed since. A review still running, a draft, a red pull request, a landed but unsettled chat and a reviewer's own chat are no longer counted.
- Changes waiting to land are listed longest-ready first, so the oldest is drained first.
