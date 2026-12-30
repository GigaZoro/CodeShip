// The size and time limits of the git calls Node buffers. Apart from git-history.cjs, so an edit to what a landing
// reads does not run the tests of every package that only takes a limit from here (AB#22096).

// Past spawnSync's and execFileSync's 1 MiB default: Git prints a line per path for `ls-files`, `status` and a merge's
// conflicts, where this repository's paths alone take 2 MB, and `cat-file --batch` prints the release notes, which grow each day.
const GIT_OUTPUT_MAX_BYTES = 256 * 1024 * 1024;

// A git call that runs away is killed instead of holding a core, and a push waiting on it, until someone notices;
// each call takes seconds even on a large worktree. SIGKILL, since one that ignored SIGTERM would hold the wait.
const GIT_CALL_TIMEOUT_MS = 5 * 60 * 1000;
const GIT_CALL_LIMITS = Object.freeze({ timeout: GIT_CALL_TIMEOUT_MS, killSignal: "SIGKILL" });

module.exports = { GIT_CALL_LIMITS, GIT_CALL_TIMEOUT_MS, GIT_OUTPUT_MAX_BYTES };
