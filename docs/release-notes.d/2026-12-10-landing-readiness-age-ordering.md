## 2026-12-10 — Changes waiting to land no longer refuse new starts

- Two finished changes waiting to land no longer refuse an implementation start with `landing_buffer_full`: one stale pull request could stop every agent start in its repository. Starts are now refused only for a full machine or red checks on main.
- A change counts as waiting to land only when it is ready and not landed yet: an open, non-draft pull request without requested changes or failing checks, or a finished review whose change no merged pull request or successful landing turn has landed since. A review still running, a draft, a red pull request, a landed but unsettled chat and a reviewer's own chat are no longer counted.
- A chat with an open pull request waits on that pull request, not on a review beside it. A landing counts only when the landing script actually ran, not when a command merely names it. A review is dated by when it finished.
- A pull request now records when it became ready to land, so one linked long ago as a draft does not jump ahead. Sends held for a full repository start the change that has been ready longest first, ahead of older sends, since landing it frees a seat.
