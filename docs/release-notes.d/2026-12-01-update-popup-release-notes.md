## 2026-12-01 — The update popup shows every change, with a time that does not drift

- The update popup now lists all the changes of each release, in the order the release notes give them. Before, a wrapped line counted as a change of its own, only the last few lines showed, and each was cut at 220 characters.
- Every release in the popup is headed the same way, by its version and when it was cut, for example "2026.1201.10 · today at 9:02 AM". A relative age ("14h ago") sits beside the time only when the exact time is known, so a release known only by its day is never given a false age.
- Releases named by their day, such as 2026.1130.9, show that day. A release with more changes than the popup holds says how many more are on GitHub.
