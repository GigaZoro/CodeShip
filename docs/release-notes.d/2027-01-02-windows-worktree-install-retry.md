## 2027-01-02 — Windows worktree setup retries transient install and sealing failures once

- Worktree setup on Windows now reruns a failed dependency install once in place of the same checkout copy (for both private-copy and in-place installs) and reruns sealing once when a file is busy (`EBUSY`), while logging which process held the busy file when Windows can identify it.
