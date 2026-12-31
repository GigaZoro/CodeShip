# CodeShip development

See [00 · development](00_development.md) for the shared architecture and procedures.

## First checkout

`vp` provides the Node version pinned in `package.json` (Node 26), so no separate Node install is
needed. The server's `devEngines.runtime` must match that pin: Vite+ uses the nearest package
declaration, while its `engines.node` remains the published support range. `check:changed` and CI
check each workspace's development Node. CI also tests persistence and migrations
on the newest Node in the published range. From the repository root:

## Provider logins

A dev server never refreshes the developer's real Claude, Codex, Grok or Pi login. The dev runner
points the server at empty homes under `<home>/provider-homes` (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
`GROK_HOME`, `PI_CODING_AGENT_DIR`), drops `CLAUDE_CODE_OAUTH_TOKEN`, and keeps Codex MCP sign-ins
in that home instead of the shared OS keychain. Claude and Codex key their keychain items to that
folder, so those items are separate too. These providers show as signed out, and the runner prints
`providers=isolated`. Claude, ChatGPT and other refresh tokens are single-use, so a dev server
refreshing a shared login signs the real app out.

Two providers are not isolated: Cursor keeps its login in the OS keychain, and OpenCode in
`auth.json` under its XDG data folder. Neither has a variable of its own for that place, and moving
`XDG_DATA_HOME` for the whole dev server would also move the tools its terminals run. A dev server
uses their real logins. Anonymous telemetry also reads `~/.codex/auth.json` and `~/.claude.json`,
read-only, to pick its id.

For a test that needs a real provider, run `vp run dev --real-providers` or set
`T3CODE_DEV_REAL_PROVIDERS=1`. The runner then leaves the environment as it is and prints
`providers=real`. Prefer [Replay](#replay-provider) otherwise. If the dev home's `settings.json`
(copied by hand) names a provider home outside the dev home, the runner refuses to start and lists
the fields: remove them or opt in. It does not rewrite your settings. Antigravity profiles already
live under the dev home.

## Checks

Keep every line of this page within 240 characters, a new sentence on a new line, so two changes to it rarely conflict.
A commit that stages this page and `check:changed` both fail a longer line ([doc-lines.cjs](../../.github/scripts/doc-lines.cjs)).

`vp run check:changed` runs CI's fast checks for your branch's changes: format and lint of the
changed files (lint of every file when the lint config, `oxlint-plugin-t3code` or `pnpm-lock.yaml` changes), `knip:check` when code or a manifest changes, the third-party license notices, the generated GraphQL checks, typecheck
of the affected packages and their dependents, the test files beside the changed files, and the
test files that import a changed file directly or through test-support code (a `*.testkit.ts`, a
`testkit/`, `testing/`, `test/` or `fixtures/` folder), and the test files beside each production
file that imports a changed file. The walk goes no further into production code, so a provider's
replay suites and the service built on a changed module run, but not every test that loads the server.
It runs exactly those files, and one that its package's config leaves out passes, as
`vp test run --passWithNoTests` would. It also runs the checks that read other files: the agent context budget and native server entrypoint checks when the server is
affected, and React Compiler coverage for only the changed web and mobile files.
Except on Windows, it runs the web scenarios a change edits, and some of those it can break by editing a step they share or a control they name, or by adding a label ([Scenarios](../internals/15_testing.md#scenarios)).
When a file that decides whether chats release a shared checkout changes, it runs `prove:family-release`, which takes several minutes.
It maps
files to packages with [ci-changes.cjs](../../.github/scripts/ci-changes.cjs), as CI does. It
compares against the closest merge base with any remote's `main`, so a fork whose `main` lags
upstream still compares against upstream, or with a ref you pass. Before any check it installs
`pnpm-lock.yaml` with `--frozen-lockfile`, as CI does, so a branch rebased onto new dependencies
is checked against them, and a `package.json` the lockfile does not match fails at once. Upstream CI still runs the full
test suites and the jobs the summary lists, so a local pass does not promise a green CI run. knip's
passes and the license check are Vite+ tasks that, like typecheck, replay their last result while
none of the files they read has changed, so a rebase over unrelated commits does not run them again.

The steps run side by side within one host-sized slot pool shared by every run on the machine
(sized by `check_slots.max_workers` when configured, otherwise one slot per two cores and per 6 GiB of total memory),
while each run caps its own take at one worker per two cores and per 6 GiB of available memory,
with a typecheck per affected package and the test step's workers counted too.
Runs in every worktree and clone on the host share that slot set, so several agents checking at once
take turns instead of overloading the machine.
While a run waits for its first slot, it already checks the format and lint of the changed files and the types of the
packages that own one (or read such a package only in their tests). These take no slot: one such step runs at a time on the
whole machine, and none beside another run's landing. If one fails, the run ends there instead of after the wait.
Lint of every file, knip and the typecheck of dependents always wait for a slot. Each minute a status line shows the active
steps, elapsed time, limits, slots and waits. The Node probe, dependency install and each
Chromium install have separate 15-minute limits. When `CHECK_CHANGED_METRICS_FILE` is set,
completed steps are saved atomically as they finish. An interrupted run leaves `complete` false.
A step keeps the slots it starts with, so the test step first waits for its own run's static checks and
then takes every slot no other run holds.
On a large machine a run takes about as long as its slowest step, usually
knip's exports pass at about 10 s.
Pass `--concurrency <n>` or set `CHECK_CHANGED_CONCURRENCY` to
cap a run's own take (`1` runs its steps one by one) without changing the host's slot pool (`CHECK_CHANGED_SLOT_BUDGET` overrides the pool size in isolated fixtures). A step that runs past `--timeout <seconds>` or
`CHECK_CHANGED_TIMEOUT` (default 900), counted in time the machine is awake, is killed with every process it started and reported as
`TIMEOUT`, not as a failing check, unless a test had already failed: the summary then names it. On macOS and Windows, whose test timers count sleep, if the machine slept during a failed
test attempt, failed and unfinished groups run once more. A run whose checkout changed while it ran fails and lists the
changed paths. One nobody edited was written inside the checkout by a check or a tool, which should
write under the system temp folder or a gitignored folder instead. Test groups run concurrently within the test step's worker
budget. Server groups run in up to four independent serial chains alongside other packages, with each
running group isolated in its own short temp folder (under `/dev/shm` on Linux when writable,
executable, and with at least 2 GiB free, under `/tmp` on POSIX when the system temp path is long,
otherwise the system temp folder) that is removed when the group ends.
Within each package (each balanced chain for the server), groups with an edited test, a test
beside an edited file, or one naming it by relative path or `@test-input` run first.
The order preserves group membership and cache keys. The final report keeps all confirmed failures. A red check with
none keeps every failure it saw and says that a retry did not confirm them.
The [duration table](../../apps/server/src/testUtils/shardWeights.json) holds milliseconds by
platform for both server shards and these chains. When deleting or renaming a measured test,
remove or rename its key in the same change. A new file uses the platform median until the
[weekly refresh](../../automations/server-test-durations.md) measures it. A platform without
any samples uses Linux timings.
Selected `node --test` suites and web scenarios run ahead of the Vitest step.
If Vite+ interrupts an in-flight
group after another group fails, the test step runs it again and reports failures across the full
selection.
A full check names failed tests when their groups finish and prints the full output once at the end of the step.
A group waiting for a retry gets no early failure report.
Set `CHECK_CHANGED_FAIL_FAST=1` (as every landing check does, including pre-wait and speculative checks) to stop remaining test groups and slow test steps at the first test failure while static checks still finish.
Slot priority stays with the turn holder.
A speculative check gets it when the turn arrives while it runs: the landing creates the file named by `CHECK_CHANGED_PROMOTION_FILE`.
Set `CHECK_CHANGED_SLOT_PRIORITY=1` (as a leased upstream-sync check does) to wait ahead of ordinary runs without preempting landing turns, blocking free slots while running, or enabling fail-fast.
Those variables, `CHECK_CHANGED_SLOT_BUDGET`, and `CHECK_CHANGED_FAIL_FAST` are stripped from spawned step and test environments.
A run under the landing turn stops every remaining step at its first failure instead, since it can no longer pass: the first step to end
`FAIL` or `TIMEOUT` stops the others, which report `STOPPED`, and the first failing test group ends the test step. Each run uses a private copy of a cache that every commit with the same install shares;
once that cache reaches 3 GiB, runs start a new one with its newest results. A replaced cache is removed 13 hours after its last run started,
and the newest cache of an install after three days without a run.
While the tests run, the step publishes the groups that passed every 15 seconds whenever HEAD and runtime inputs match,
and again when it ends, even after a timeout or interruption. The log lists the five slowest
groups that ran, excluding replays. Cached tests get named environment inputs. When adding one,
include it in `testEnv` in [cached-tests.ts](../../scripts/lib/cached-tests.ts).
A mid-run difference (such as a short-lived test scratch executable) holds back only that publish, and later clean checks resume publishing;
only the comparison after the tests end decides whether the test step is discarded. A force-killed
run loses the groups no publish has reached yet: those that passed after its last publish, or whose
publish failed or found the inputs could not be compared. The summary names a publish that failed,
and later runs rerun its groups. Retries and rebases across
worktrees and chats, each with its own install, reuse a group when the tree's file modes, link
targets and gitlinks, execute access, the group's inputs, install state, tracked environment, user,
umask, and host capabilities match, at any commit. A group's inputs are the checkout files its tests
read, hashed when the group ends. Vitest skips the server build's Git metadata lookups.
A group in which a Git process opens, clones or fetches from this
checkout, or names it or its Git directories in an argument or a `GIT_DIR`-style variable, as Git's
trace2 events report, also keys on HEAD, so it reruns at every commit. Git run with `GIT_*`
variables removed or replaced, Git given a relative path to the checkout from a folder outside it,
or a test that reads `.git` itself escapes that and needs an uncached task. The machine's programs,
network interfaces and cgroups, Git state beyond the commit (the index, refs, config and other
branches, which a group that reads Git does not key on either), the read and write permissions of
checkout files, and files another process rewrites during the run are not
inputs, so a pass still replays after a program its tests run
changes or goes away. A test whose coverage they decide, such as one that skips cases without a
program or a cgroup it may join, or runs a program a variable names, or that writes a report another
step needs, needs an uncached task.
Tests run with the PATH their check was started with, less the wrapper folder Codex adds for each chat.
The key holds its folders, but their order only where two of them hold a program of the same name when the check starts.
On Windows, with more than 256 different folders, and for a folder whose programs are not certain, the key always holds the order.
A test that reads PATH as text, or runs a tool that does, needs an uncached task if the order decides its result.
A group runs its files with the options of the test script of
the nearest enclosing package that has one, as CI runs that package's suite. `check:changed` passes a
test that package's config leaves out, so it refuses a script that adds anything but
`--passWithNoTests`, `--config`, `--dir` and `--project` with literal values: a filter such as a file
name or `-t` would pass a test it never ran, and `|| true` would hide a failure. The repository
command guard checks every package's test script when a manifest changes, so the change that adds
such a script fails, not the next one that changes a test in that package. A test that skips without a host capability, such as file symlinks or the IPv6 loopback,
reads it from `packages/shared/src/testing/hostCapabilities.ts`. The command probes those
capabilities once, keys the cache on them and passes them to its tests; a probe of the test's own
would replay the skip after the host gains the capability. With `T3CODE_TEST_KEEP_PROVIDER_ENV=1`,
every group runs uncached, because only uncached tasks get the provider variables it keeps. When the
whole-run cache matches, the command validates the selected groups and reuses the previous summary
for the other checks.

Editing a changed file during checks fails the run because tests keep the first version they
load. Editing and restoring a file during a run, or changing an installed package in place, can
invalidate even an uncached verdict. A generated declaration that the checks themselves rewrite
keeps the whole-run pass out of the cache, and fails a run that reused an earlier pass, because
only its tests saw the new file. Each test step may take as long as a landing turn (3 hours), however many
files it runs: a few heavy files on a loaded machine outlast any per-file allowance, and a timeout fails
the run with no failing test. `--timeout` and `CHECK_CHANGED_TIMEOUT` set another limit, and so does
`CHECK_CHANGED_TEST_STEP_MAX`, with which a landing that holds the turn passes what its lease has left. A hung
`node --test` file, which has no per-test timeout, can use that whole time; under the turn, a lost lease
also stops it.

The checks select their files from the tree a commit of the checkout would get under Git's own
settings: tracked changes and untracked files that are not ignored. Each pass, a cached one
included, leaves a receipt that names that tree. No later pass replaces it. Receipts live in the repository's git
directory, so every worktree shares them. The tracked pre-push hook
([.vite-hooks/pre-push](../../.vite-hooks/pre-push), through
[check-changed-receipt.cjs](../../.github/scripts/check-changed-receipt.cjs)) refuses a push to
`main` unless a pass covers the pushed commit's tree and compared it against the commit the remote's
`main` is at, so every change the push brings was checked. Land from a worktree with nothing to commit
and no scratch files: the landing (below) runs the checks after its rebase, against that commit. Git runs these
hooks itself because `core.hooksPath` is `.vite-hooks`: `machine-config.json` declares that, and
`node ~/.agents/tools/machine-config.mjs check <checkout> --fix` applies it. A checkout with no
install still runs the push gate. Nothing runs `vp config`: it would point `core.hooksPath` at its
generated `.vite-hooks/_` shims, which exist only after an install.

The pre-commit hook runs `vp staged --no-stash`. The warning about skipping the backup is expected.
All worktrees share `refs/stash`, so two simultaneous commits could block each other or drop the
wrong backup. If a task fails, inspect its edits in both the working tree and the index before
retrying. The hook leaves those edits in place.

The hook hides the unstaged parts of partly staged files while tasks run. It stages edits only to
files matched by the tasks, then restores the hidden parts. A three-way restore uses a copy of the
index so that only conflicts carry over to the real index. Resolve any conflicts Git reports.
Some failures, such as an unstaged deletion that conflicts with a formatter edit, can leave a
recovery patch without conflict markers.

If the hook cannot finish restoring your edits, it prints the path to
`lint-staged/<run>/unstaged.patch` under the worktree's Git directory. Inspect the patch and
`git diff` first. Some edits may already be back. If the entire patch is missing from the working
tree, run `git apply --check --unidiff-zero '<patch>'` from the repository root, then use the
printed `git apply --unidiff-zero '<patch>'` command in Git Bash or sh. The patch has zero lines of
context. If only some edits are missing, recover those by hand. Check `git diff --cached` before
committing again.

When updating Vite+, run `vp test run scripts/pre-commit.test.ts` against the installed bundle.
Keep literal path handling scoped to file lists so `file[1].txt` cannot match `file1.txt` and
`git stash push --keep-index` can still use its internal `:/` pattern in backup mode. The patch
also preserves POSIX backslashes, file type changes and raw file contents despite diff drivers.
The hook stops on unreadable Git output, non-UTF-8 file names, or an obstruction that restoring a
tracked file would delete. Rename the file or move the obstruction aside before retrying.

Run `vp run check:changed` with `t3_command_run` (`timeoutMinutes: 720`) on the committed head before
any review round. Set `CHECK_CHANGED_FAIL_FAST=1` for it, so that it ends and wakes you soon after the first
failed test group; without it the run goes on and lists every failure. The limit is the runner's maximum. Node tests, web scenarios, Vitest and the React
compiler check can each take three hours in sequence. Slot waits, setup and extra batches can
put a healthy run over that limit. Rerun an interrupted check to reuse its completed groups. `node .github/scripts/check-changed-receipt.cjs covers <sha>` answers whether
a pass covers a commit for review: it exits 0 when one does, 1 when none does, and 2 when it cannot
tell or the commit is on a remote's `main` already. A review does not wait for `main`, so the pass
it accepts compared the commit's tree with its merge-base with a remote's `main`, the base a run with
no ref picks.

Use `*.browser.test.{ts,tsx}` for tests in `apps/web` and `apps/server` that need bundled Chromium.
Web tests run inside Chromium with the React Compiler on. Server browser tests run in Node and
launch Chromium through Playwright Core. `vp run check:changed` installs the Chromium build for
each selected app. Before running these tests directly on a new machine or after a Playwright
upgrade, install the build from the repository root:

- Web: `node apps/web/node_modules/playwright/cli.js install --only-shell chromium`
- Server: `node apps/server/node_modules/playwright-core/cli.js install --only-shell chromium`

Use `vp run lint:mobile` for native mobile changes. CI owns the full suite; see
[ci.yml](../../.github/workflows/ci.yml) for its current jobs.
CI runs the `apps/server` suite on Windows too, as eight duration-balanced `Test Server Windows`
shards. To reproduce one locally on Windows, run `vp test run --shard N/8` from `apps/server`. In a
fork, [windows-check-fork.yml](../../.github/workflows/windows-check-fork.yml) runs `check:changed`
on Windows for every push to `main`, because the push gate runs it only on the machine that pushes.
`check:changed` runs only the tests a change selects. Each push to `main` also requests the full
[Windows suite](../../.github/workflows/windows-suite-fork.yml) to catch failures outside that selection.
The current suite finishes while GitHub keeps only the newest waiting run for the same branch.
That run covers the combined changes, so an intermediate commit can have no suite result of its own.
The suite uses the same temp folder depth as the landing check so both expose overlong Windows paths.
Its Upgrade under load job is the only run of the test that updates and crashes a real server mid-turn.
Its Scripts job also runs `prove:family-release`, which checks that related chats can release and resume a shared checkout.
It runs there after every push because `check:changed` runs the proof only for the files most likely to break it.
Run `vp run prove:family-release` from `scripts` to repeat the check with a disposable server and repository.
For a change to desktop packaging, the same run also calls
[desktop-package-fork.yml](../../.github/workflows/desktop-package-fork.yml), which stages, packages
and verifies the unsigned Linux (AppImage and deb) and Windows (nsis) apps as a release builds them,
so a file a package target adds to the app fails the landing instead of the release.
[desktop-package-changes.cjs](../../.github/scripts/desktop-package-changes.cjs) lists what counts as
packaging; a Windows host dispatches the pre-push run only for those changes. The workflow also runs
by itself on other branch pushes, apart from the landing's own refs, and on pull requests from forks.
After landing, the ship skill and the upstream sync run
`node .github/scripts/windows-check.cjs <commit>`, which waits for that commit's windows-check-fork.yml
run and exits 3 with its failures when it does not pass. Without a token GitHub shows no runs of a private fork, so
there it exits 3 as `unreadable`.
Before a review, `node .github/scripts/windows-tests.cjs <commit>` runs only the test files the commit edits
since it left `main`, in one job of the same workflow, and answers the same way, except that `none` exits 3 when the
commit has test files to run. A commit already on `main` exits 3 as `unreadable`, because its own edits can no longer be
seen: use `--file`, or `windows-check.cjs` with the last commit of the push that landed it, the only one GitHub runs.
Add `--file <test file>` for each other test to run, such as the one that reads a helper the commit changes. The
result lists edited files the package leaves out under `excluded`. The `test_upgrade_chaos` job runs the upgrade test
separately. Naming an excluded file with `--file` fails the run. An `unfinished` run may still be going. Check its URL
before starting another.

### Trust in cached passes

A cached pass is only as good as the inputs Vite+ saw its check read, and a green commit cannot show that a pass should have failed.
So each machine compares its cached passes with uncached runs every day: the scheduled task [cache-audit.md](../../automations/cache-audit.md) runs `vp run cache:audit` on latest main.
The comparison runs every check uncached, and again as recorded where a cached pass that still matches did not hold.
The pass of a changed test in random order is one of its own, so the comparison runs that order again too: the plain run says nothing about it.
It also edits a file a cached test reads, itself and through a child process, and expects the test to rerun each time.

- A check that fails twice against its cached pass is suspended for that clone: every later run first prints an `ALERT:` line, then runs it uncached.
  Only a check that ran to its end counts, on the files the comparison started with. One that was stopped, or a checkout that changed meanwhile, leaves the comparison incomplete, whatever failures were printed.
  Once its fix is on main, `node scripts/cache-audit.ts resume <check>` lets runs cache it again. Until then no run records a summary for later ones to reuse.
- The same finding retires every pass the clone recorded, since what hid one failure may hide others.
  Each cached pass and each receipt names the audit's epoch, and a wrong pass starts a new one, so the next run in each checkout starts cold.
  The push gate, reviews, landings and the upstream sync all read the receipts, each time they need one, so none of them counts a retired pass.
  A landing asks again right before each push, and its push gate takes only a check that a landing ran.
  A receipt of a run that replayed no cached pass names no epoch and keeps counting.
- An edit that the cache misses retires them too, and runs neither replay nor share passes until a comparison is clean again.
- A run that was under way when a comparison found a wrong pass fails and asks to be repeated, since it may rest on that pass.
- Cached passes count for 48 hours after the last clean comparison started.
  Past that, or in a clone that never had one, `check:changed` runs every check uncached and says why. It still shares its test passes for later runs.
- After 36 hours without a clean comparison, counted from a clone's first check if it never had one, every run first prints an `ALERT:` line, since the task is then off or failing.

`node scripts/cache-audit.ts status` shows the last comparison and the suspended checks, which live in `t3-check-changed/cache-audit.json` in the clone's common Git folder.
Each finding also stays there as a `TO FILE:` line until `node scripts/cache-audit.ts filed '<title>'` says that its work item exists, so a later clean comparison cannot hide one that nobody filed.
Do not move or delete that file: a file that cannot be read stops all replay, because it may name wrong passes.
`node scripts/cache-audit.ts recover` replaces it, keeps suspended the checks it still names and keeps its missed-edit finding, then prints what is left to file.
When it no longer tells which checks were suspended, the command asks for their names, or `none`.
`check:changed` keeps its type check, knip and license passes in a cache of its own, so it shares none with a plain `vp run typecheck`.
The comparison covers the test groups, typecheck, knip and license passes. Format, lint and `node --test` files are never cached.
`vp run cache:audit` fetches main and refuses any other commit: a branch's own failures say nothing about the cache, and what it finds decides what every later run trusts.

A failed `check:changed` keeps the tree it ran on for 14 days, at most 200 of them, so that a change to test selection or to the cache can be tried on real failures.
Each is a local commit on the compared base, whose message holds the failed steps and tests as JSON:

```sh
git log --no-walk --glob='refs/t3/failed-checks/*'
```

### Windows shadow sample

With a current `origin/main` and GitHub CLI access to Actions logs, run
`node .github/scripts/windows-shadow.cjs collect <file>` with a new JSON path outside the checkout.
It reads the last 100 landing dispatches oldest first, excluding reruns. It keeps the first
conclusive landing dispatch per distinct tree that reached public main. Candidates that never landed are
absent, so this sample cannot estimate rejection rates. Expired logs require a fresh window.
No branch is published and no job starts.

Keep that file private. On Zoro-PC run `node .github/scripts/windows-shadow.cjs replay <file>`
with that same sample. It uses a temporary public clone and saves after each check. Repeat
with the same file to resume. Hosted time includes queueing through the last Windows shard.
PC time includes installation and the unsharded check. Both exclude desktop packaging.
Each replay uses a private receipt for Windows worker retries and Cursor cleanup quarantine.
Collect a fresh sample if you have results from before replays used receipts.
Only consider planning a move to an organization after all 20 verdicts agree and the hosted
median is at most 20 minutes. An incomplete sample leaves the decision at no-go.

### Unused code

`vp run knip:check` checks unused files and dependencies across the repo, then
unused runtime exports in `apps/server`, `apps/desktop`, `apps/web`, and every internal package under
`packages/`. CI enforces both checks.
Exported types and Effect schemas are allowed without consumers. The schema preprocessor
recognizes schema types, including aliases and schema classes; functions that create or decode
schemas remain checked. Canonical Effect service construction APIs stay exported with an explicit
`@public` annotation, which Knip recognizes. Completely unused files remain checked too.
Named exports in web UI component modules are kept as complete component sets. Knip ignores
unused exports in `apps/web/src/components/ui/*.tsx`, while still reporting an entire unused file.
Use `vp run knip --workspace apps/web` to audit one workspace, including exports,
or `vp run knip:production --workspace apps/web` to find code kept alive only by tests.
The full export audit still has findings and is not a repo-wide CI gate. Extend the
export check's workspaces (`KNIP_EXPORT_WORKSPACES` in
[cached-tests.ts](../../scripts/lib/cached-tests.ts)) as more workspaces become clean. Review callers before
deleting code; production mode can also report development scripts and test fixtures.
Runtime-discovered entrypoints and dependency exceptions belong in [knip.jsonc](../../knip.jsonc).

## Landing on main

### The turn

A pass of `check:changed` covers only the tree it checked, and main moves faster than a slow machine's check, so landers wait in a first-come, first-served queue on origin.
`node .github/scripts/landing-turn.cjs land` takes its turn by claiming the lease at `refs/heads/landing-lease/main` on origin.
One atomic push then moves main and deletes the lease (and any candidate ref), and origin refuses it unless the lease is still the commit this lander holds.

### Approval for the candidate

Record the independent review with `~/.agents/tools/review-receipt.mjs record` on the machine that dispatched the reviewer.
Use the reviewed commit and its full diff base. For a work item, include `AB#<id>` in the commit subject and pass the same ID with `--item`.
Only first-parent subjects identify the stack’s items. The review still covers the full diff, including merged code.
One review of the entire stack under one of its items covers the stack. For work without an item, omit `--item` for a commit-scoped receipt.
The managed repository requires approval even when the candidate omits the item or removes the machine manifest.

The lander checks approval before queuing unless a finalizer can supply it under the turn.
It always checks the final candidate after validation and the pre-push hook checks Git's proposed update again.
For offload, keep the reviewing environment online and linked from the publishing host.
Both need a CodeShip version that supports linked review decisions and the shared receipt verifier.
The host asks that environment for a fresh decision each time, including after a cached check or a custom finalizer.
If main advanced, the verifier must prove the rebase identical before approval can carry over. The rebased tree still needs its own checks.
On `review-failed`, check the reported cause, the link and the original review.
If the change differs, have the new candidate reviewed.

### Checks before the wait

Before the wait it rebases onto main and runs the checks, so a conflict or a failing check shows at once and holds no turn,
and each run of the checks reads a private checkout of the commit to land (a detached worktree from the clone's bounded warm pool in the user's cache folder—at most two,
capped further by the machine's check budget `min(floor(cores / 2), floor(totalMem / 6 GiB))` and overridable with `T3_LANDING_WARM_CHECKOUTS`—reset to the commit but for its `node_modules`,
so `vp i --frozen-lockfile --prefer-offline` and Vite+'s cached typechecks start warm;
a slot left dirty by a killed holder or whose `vp i` fails is rebuilt cleanly).
Pre-turn checks never create overflow checkouts.
While every warm slot is busy they wait in a local first-come, first-served queue backed by OS-released SQLite locks.
Git-locked checkouts are skipped. If every warm checkout has a Git lock, the pre-turn check reports the paths and lock reasons. Use `git worktree unlock <path>` when that checkout can be used again.
If the local check passes first, the slot is available while the lander waits on Windows.
When Windows rejects the candidate first, the lander stops the local work before returning its checkout slot and releasing any turn it holds.
Once a waiting lander takes a slot, it re-checks its worktree and rebases onto fresh `origin/main` in place if main moved while it waited.
Only the turn holder (`turn !== null`, for `finalize` or an under-turn re-check) falls back to a transient overflow checkout when all warm slots are busy,
stopping any active child tree before removing it after the run or on stop, so it never stalls behind pre-turn landers.
Thus an edit to the lander's worktree meanwhile cannot reach the checks, and a turn lasts for the push alone unless main moved during the wait; then the lander rebases and checks again under the turn.
The receipt of a `check:changed` that a landing ran saves every landing of that clone the same check for a day:
none checks that tree against that base again, before the wait, in speculation or under the turn.
So a rerun after a Windows rejection, a lost turn or a refused push goes straight on, and its record names the skipped stages (`reusedChecks`).
Only a landing's own passes count because they read a private checkout, which the receipt names. A `vp run check:changed` in a worktree is not reused.
A Windows pass is noted in `t3-landing/passed/` in the clone's common Git folder and reused the same way (`windows` in `reusedChecks`); a run that was skipped, stopped or unreadable never counts as one.
When a holder must run `finalize`, an under-turn re-check, or await an in-flight speculative pre-check,
it atomically publishes its candidate commit to `refs/heads/landing-lease/candidate` (and records `candidate` on the lease commit) and removes it on push, release, or lapsed-lease takeover;
the first waiter in the queue speculatively rebases and pre-checks a private checkout against that candidate without touching its worktree or claiming under-turn priority,
and if the holder lands that exact commit and the rebased tree matches, the waiter reuses the pass (still running `finalize` if configured), skips `underTurnCheck`, and pushes straight to `main`.
A candidate that changes the landing's own scripts is checked early too. The `speculativeChecks` counts show how many started and why each other candidate was skipped.
Before it queues for a warm checkout, `land` checks the format of the files the branch changes with the worktree's own formatter and stops with `format-failed`,
because `git rebase --continue` runs no pre-commit hook on a conflict resolved by hand.
The early check installs nothing: a worktree without the gate's formatter, or one that cannot run it, is left to `check:changed`.
It then runs `check:changed`'s release notes step on the commit and stops with `release-notes-failed`, since that step needs no install and otherwise first ran after a check slot.
A branch that was behind main starts again from the rebased tree, so the wait and the turn run the rebased copy of the script, which holds main's changes to it.
A landing refuses to start while the volume of the clone's Git folder or of its warm checkouts has less than 10 GiB free, since running out halfway loses its status.
`T3_LANDING_MIN_FREE_BYTES` sets another floor in bytes; the landing tests set it to `0`, so their result does not depend on the host's free space.
A landing that stops after its rebase changed `pnpm-lock.yaml` runs the frozen install in the lander's worktree, so the formatter and hooks there match the gate's before the next fix is committed.
A lander pushes the commit its checks passed for, stops if its checkout moved to another commit while it ran, and gives up on a fetch or push of main that does not finish within ten minutes awake; one the machine slept under runs again.
Once the checks have passed, a read of origin that fails is tried again for the same ten minutes the wait allows, so one stalled answer does not send hours of passed checks back to the start.

When a rebase stops only because main and the branch both appended migrations to `apps/server/src/persistence/Migrations.ts`,
the lander renumbers the branch's new ones after main's last in their registry, upstream's `Migrations/` or the fork's `CodeShipMigrations/`, and goes on.
What names them moves too: their files, imports and entries, and in any tracked text file the paths written `/Migrations/NNN_Name.`, `/CodeShipMigrations/NNN_Name.` or, beside them, `./NNN_Name.`.
So do the stop points written as `toMigrationInclusive: N` or `toCodeShipMigrationInclusive: N` in TypeScript files at the migrations renumbered so far, on the lines the branch added since the previous renumbering.
A stop point the rewriting misses, such as one a commit after the last renumbering adds, keeps its old number, so the landing stops instead when the rebased branch still names an old number or file.
A number held in a variable or computed, or a path written another way, such as without its extension, is neither rewritten nor seen by those checks: only the landing's typecheck and tests catch it.
While checks run before the queue and while waiting for the turn, the lander probes changes on main without touching the topic worktree.
A conflict stops both checks and reports the affected files.

### Lease lifetime

The lander renews the lease every few minutes, so a lander that dies or sleeps frees main within ten minutes, and a turn ends three hours after its take.
A lander that makes no progress for 30 minutes awake outside its checks loses the turn, and gives it back at most five minutes later even if its landing still waits on something.
The lease names the step its lander is in and when that step began.
Before its push the lander renews the lease once more, and it stops a push that would outlast that lease.
A push whose answer was lost counts as landed when main is at its commit or descends from it.
A landing run again after its lander died, or after its answer was lost, reads main before it checks anything, and again whenever it waits or rebases:
when main holds its change, as this commit, as a rebased copy with the same author, date and message, or as the same content in another commit,
it pushes nothing, moves the worktree to main's copy and answers `landed` with `alreadyOnMain: true`.
A waiting lander treats a lease as given up once it has watched it unchanged for ten minutes awake, or, for a holder on another machine, once its clock says the lease was last renewed more than twenty minutes ago,
so a waiter whose clock runs less than about 15 minutes ahead never takes a lease its holder still renews (10 minutes while the holder pushes).
A holder on the waiter's own machine slept whenever the waiter did, so a sleep they share hands over no lease.
Until every machine lands with this version, a waiter on an older one, which goes by the lease's expiry alone, can take a holder's lease when its clock runs more than about 5 minutes ahead;
that holder then loses its turn and pushes nothing, so main stays intact.
A lander also records the turn it takes in its clone's Git folder,
so on Linux a waiter in a worktree of that clone takes over a lease whose lander has exited in the same kernel boot and PID namespace with no push to main in flight, without waiting for it to lapse.
`node .github/scripts/landing-turn.cjs holder` prints the current lease and, when a worktree of this clone took it, the checkout and process that hold it.

### The upstream sync's lease

The weekly [upstream sync](../../automations/upstream-sync.md) goes before other landers on the files it resolves, since every change to them on main is another merge for it.
While it has files to resolve, it holds a sync lease at `refs/heads/landing-lease/sync` on origin:
its tranche's upstream commit and run, those files and the ones that import them directly (except for a file more than 50 import, such as a barrel), and an expiry 90 minutes after its last renewal.
While that lease is live, `.vite-hooks/pre-push` refuses a push to `main` that changes a leased path, or every push when the run's state file sets `blockAll`, naming the expiry; other pushes land.
`land` watches the sync lease across slot waits, pre-wait checks, Windows checks, speculative checks, queue waits, and under-turn checks so a newly taken overlapping lease stops work promptly and releases any slot, queue entry, or turn.
When an overlapping sync lease is live, `land` waits outside main's queue, warm checkouts, and worktree lock for up to four hours awake (`phases.syncLeaseWait`, carried across `rebased` relaunches).
Once the lease clears or expires, `land` rebases onto fresh `main` if needed and resumes automatically; if the awake wait budget runs out, it stops with `sync-lease`.
A lease expiring more than 100 minutes ahead came from a wrong clock and blocks nothing.
A push that holds the lease's upstream commit, the sync's own or any made on top of it once landed, passes.
The sync releases the lease when it lands or holds, and one it stops renewing blocks nothing once it expires, so nobody removes it by hand.
`git fetch origin refs/heads/landing-lease/sync && git show -s --format=%B FETCH_HEAD` prints it.

### Queue and push gate

A call to origin that runs past its limit, and the checks of a lost turn, end with every process they started:
on macOS and Linux each runs in a process group of its own, which also ends when the lander dies, and on Windows the shared tree walk ends it.
The queue drops entries that stop refreshing, and a waiting lander gives up only once neither the queue nor the lease has moved for longer than a whole turn awake, so a night asleep does not end its wait.
On macOS and Linux a lander also gives up within seconds, as `orphaned`, once the process that started it has ended, since nobody reads its result and the landers behind it wait for it.
It does so whether it waits for a check slot, runs its checks before the wait or waits in the queue; a lander that holds the turn goes on to its push.
When a landing that rebased loses its starter, its first process ends, and the relaunched landing, an orphan in turn, gives up the same way.
Windows does not show that a parent ended, so a lander there keeps its place.
A remote landing keeps its place too: its run on the landing host outlives its lander by design, and landing again follows that run.
Origin is public, so a lease and a queue entry name their machine by the first 12 hex digits of the SHA-256 of its host name;
`node -e 'console.log(require("node:crypto").createHash("sha256").update(require("node:os").hostname()).digest("hex").slice(0,12))'` prints this machine's.
`.vite-hooks/pre-push` refuses a push to `main` from anyone else, one that does not delete the lease in the same push, one without approval or one for a tree no pass covers (the hook cannot tell whether a push is atomic,
so land only with `land`), and a `check:changed` run the lander starts under the turn has the machine's check budget to itself:
from its first step until it ends, other runs start no new step, while steps they already run finish.
`vp run check:changed` for your own work needs none of this.

### Landing records

Every `land` run, failed ones included, appends one JSON line to `t3-landing/landings.jsonl` in the clone's common Git folder (`git rev-parse --git-common-dir`):
what it landed, the stage it ended in, its final status, the check mode (`checkMode`), the time of each phase and what failed.
At publication, compare the candidate (`head`) with `reviewedCommit`, the original review subject or the closest receipt on refusal. A missing subject is recorded as `null`.
[landing-record.cjs](../../.github/scripts/landing-record.cjs) and [landing-turn.cjs](../../.github/scripts/landing-turn.cjs) write the fields.
A record never names a host or an absolute path; the fleet metrics export uses aggregate counts and timings only.
Every record that did not land names the step it failed at in `failedStep`, one of the fixed set in `FAILED_STEPS`.
It is a check:changed step's kind (such as `lint`, `typecheck` or `test`), `install`, `timeout`, `stopped`, `windows-check`, `rebase` for a conflict, `push` for a lost turn, `guard` for a refusal, `remote`, or `other`.
A failed check also carries `failedGroupHash`, which matches the same failing steps across landings without naming them.
`localSlotWait` and `checkSlotWait` record 0 for a landing that did not wait, so their percentiles cover every landing.
`turnSlotWait` is the part of `checkSlotWait` waited under the turn, and records 0 for an under-turn check that did not wait.
A new check:changed step or landing status without a `failedStep` fails `landing-record.test.cjs`.
A run that rebases before its wait and starts itself again writes one line.
Conflict records include up to 20 repository-relative paths when the lander can identify them.
For an offloaded landing, both clones may record the outcome.
Read one clone's journal when counting attempts.
A full file of 1,000 lines moves to `landings.1.jsonl`, replacing the one before it, and a killed lander writes nothing.
`node scripts/landing-metrics.ts` summarizes these records per day (see [Landing metrics](./release.md#landing-metrics)).
These records also bound retries: once two `check-failed` lines for the same tree and base name a `FAIL` step, `land` refuses to run `check:changed` on that tree against that base again (`check-backoff`,
naming the runs and their steps), because a third run of unchanged code almost always fails again and holds a check slot other landers wait for.
The tree, not the commit, since each rebase onto the same main, remote landings' included, makes a new commit of the same code; a change to the code or a move of main gives a new tree.
Runs that only timed out or failed outside the steps (an install) do not count.

Waiting landers stagger their polls and reuse a lease commit's metadata until origin advertises a different commit.
When a fallback lease release fails, the lander retries for up to ten minutes awake; if release still cannot be confirmed, the command prints any landed commit and exits nonzero.

### Remote landings

To offload a landing to another machine over SSH, pass `--remote <host[,host2,...]>` (or set `T3_LANDING_REMOTE_HOST` or `git config --local t3.landingRemoteHost <host[,host2,...]>`),
optionally with `--remote-dir <path>` (or `T3_LANDING_REMOTE_DIR` or `git config --local t3.landingRemoteDir <path>`) when the remote checkout is not in a standard location (`~/CodeShip`,
`~/code/CodeShip`, `~/dev/CodeShip`, `~/repos/CodeShip`, `~/src/CodeShip`, `~/projects/CodeShip`, or `~/Projects/CodeShip`);
single-quote tilde paths locally (for example `--remote-dir '~/CodeShip'`) so the local shell does not expand `~` to the local home directory.
Precedence is `--local` > `--remote` > `T3_LANDING_REMOTE_HOST` > `git config --get t3.landingRemoteHost` for hosts, and `--remote-dir` > `T3_LANDING_REMOTE_DIR` > `git config --get t3.landingRemoteDir` for the remote checkout path.
Remote targets must be POSIX SSH hosts (Linux or macOS, not Windows PowerShell or `cmd.exe`), and any candidate matching the current machine (by hostname, short hostname, or loopback) is skipped automatically;
if all candidates match the current machine, the lander logs that and lands locally without probing SSH.
On Windows the lander starts the SSH client that comes with Windows, whichever shell runs it: the one that comes with Git cuts long remote commands short.
Pass `--local` to force local landing when `T3_LANDING_REMOTE_HOST` or `t3.landingRemoteHost` is set (`--local` cannot be combined with `--remote`).
After running the same local worktree cleanliness checks first, the lander probes every remaining candidate host concurrently over batch-mode SSH,
checks that its checkout matches this repository's `origin`, and picks the reachable host with the lowest normalized 1-minute load (`load1 / cpus`, preferring known load and preserving list order on ties).
If no candidate host is reachable or ready, the landing is refused instead of running here; an unreachable or timed-out host is probed once more first.
A refused landing exits 1 with `{"status":"remote-refused","remoteFallback":"<reason>"}` and prints how to fix the reason on stderr.
It writes one landing record whose `remoteFallback` is `ssh-auth`, `host-key`, `unreachable`, `timeout`, `ssh-missing`, `node-missing`, `checkout-missing`, `origin-mismatch` or `invalid-output`.
Run `land --local` to land on this machine anyway. `scripts/landing-metrics.ts` reports the share of attempts that ran on the landing host and the refusals by reason.
Before staging an offloaded landing, the submitting clone lists files it shares with other unmerged local worktrees using its local tracking ref.
Use the list to coordinate overlapping changes, especially when two branches are fixing the same behavior.
Once a host is selected, it pushes `HEAD` to a unique staging ref under `refs/heads/landing-staging/`,
runs `landing-turn.cjs land --local` (with `--finalize` forwarded and `T3_LANDING_REMOTE_HOST` / `T3_LANDING_REMOTE_DIR` cleared
so remote git config can never recurse) in a temporary remote git worktree without touching the remote host's main checkout,
cleans up the temporary worktree and the staging ref on `origin`, and syncs the local branch to the landed commit if the local worktree stayed clean and at the original commit.
The remote landing runs detached under `nohup`, with its output and exit code in a run folder (`$TMPDIR/t3-remote-land-<id>`) on the host, so a dropped SSH session does not end it:
the lander reconnects with backoff and resumes the output from the bytes it already has, and a stopped lander stops the remote run.
A finished or failed run removes its own worktree, branch and temporary refs, including a commit its own rebase made, which the worker records in the run folder.
Later landings on the host clean up abandoned remote worktrees and their temporary refs, preserving active, locked or unrecognized checkouts and any branch holding a commit the run did not make.
A run whose own cleanup failed keeps its run folder, and a later landing on the host finishes the cleanup.
The sweep names each of this clone's runs it has kept for over two days and says why it kept it.
Logs left behind after a disconnect remain available for two days.
Once remote execution has started, a remote check failure, conflict, or lost connection never falls back to local landing so two landers cannot race on the same change.
The worktree's Git folder remembers the run until the lander knows how it ended,
so a landing run again after its lander died, or was stopped while the run outlived the stop, follows that run again (`reattached: true`) instead of starting another.
It starts afresh only once the host says the run ended without landing and main lacks the change.
If a local error interrupts the check of main after launch, the remote run may still push.
Fix the reported error and land again to follow the same run.
When the lander cannot reach the run again for about a quarter of an hour, or the run died without an exit code, and main does not hold the change, it reports `remote-disconnected`: land again later to follow the same run.
If the run exits without reporting a result (`remote-failed`), inspect its output for the cause.
To land on this machine after either outcome, first confirm the remote run has stopped and fetch `origin/main`.
The remote run rebases before it pushes, so retry with `land --local` only if `git cherry origin/main HEAD` still lists a commit with `+` and the problem is specific to the host.

## Desktop artifacts

The staged app, the Windows server sidecar and the CLI archive install exactly the versions in the
root `pnpm-lock.yaml`, with the root workspace's patches, overrides and package extensions. A
package, dependency or patch the root lockfile does not hold, or a dependency it lists that the
stage would drop, fails the build instead of resolving from the registry, so run `vp i` and commit
the lockfile after changing a dependency. Staged installs get only the allowlisted variables in
`scripts/lib/child-env.ts`, so their install scripts never see signing, notarization or registry
credentials.

Release jobs build in two steps so no install runs with signing credentials: `--phase stage
--stage-dir <dir>` builds and installs everything that ships into an empty `<dir>`, and `--phase
package --stage-dir <dir>` signs and packages that stage for the same platform, arch, target and
version at the same commit. `scripts/build-cli-archive.ts` takes the same two flags.

Every desktop build stages Electron the same way: it downloads the zip for each target
architecture into `<stage>/electron-dist` and checks it against the SHA-256 in the locked
`electron` package's `checksums.json`, and electron-builder unpacks that zip instead of
downloading its own. `ELECTRON_MIRROR` sets the download host. Mac App Store targets (`mas`,
`mas-dev`) are rejected: they package Electron's separate Mac App Store build, which staging does
not download.

## Working notes

- **Home.**
  The fork lives on GitHub (`GigaZoro/CodeShip`). Check `git remote get-url origin` before publishing.
  Azure Boards tracks follow-ups separately. An Azure Repos project or repository does not
  configure a Git remote or authorize uploading unfinished work.
  `gh` in a checkout defaults to upstream `pingdotgg/t3code`, so pass `-R GigaZoro/CodeShip` for the fork's runs and releases, and check `gh api repos/GigaZoro/CodeShip/actions/workflows` before relying on CI:
  `release-fork.yml` runs no tests, so `check:changed` is the only test gate.
- **Follow-ups.** The fork's GitHub Issues are off. Implement a suggested fix; what cannot be finished goes in the private Azure DevOps project `CodeShip` through agent-config's `long-term-fix.mjs`, and is started at once.
- **A worktree without setup.**
  With no `node_modules` and no `.t3/setup-*` marker, run `T3CODE_PROJECT_ROOT=<main checkout> node scripts/setup-worktree.ts` from the worktree.
  Setup needs the main checkout path before it can write its markers.
- **A worktree that takes gigabytes.**
  Worktrees share their packages with the pnpm store through hard links, so one adds about 0.3 GB besides its checkout.
  pnpm copies a store file instead when its read or run permissions are not those the current `umask` gives, as after an install over SSH under `umask 077`.
  A file that pnpm adds gets those permissions from the folder it creates it in, `files` itself for a large one, so a store whose folders are private keeps adding files that pnpm copies.
  On Linux, after the install, setup lets everyone read the more private files and folders of the store that install recorded, unless its own `umask` keeps new files private too.
  It replaces such a file with a checked copy instead of changing it, because an install may link to the old one and its setup proof records each file's mode.
  The worktree just installed keeps its copies, and later ones link.
  On ext filesystems, when it found nothing to open there, it also checks up to 200 packages and warns when most of them are copies.
  A setup that is short of time skips or stops this repair, keeps what it already opened, says so and finishes normally.
  `stat -c %h node_modules/.pnpm/<package>/node_modules/<package>/package.json` prints 1 for a copy on ext4.
- **Interrupted worktree setup.**
  On Windows, if setup can't verify its private dependency copy, it tries an in-place install and removes the copy when setup finishes, even if the install fails.
  It prints the reason first, because the second install doubles the setup time.
  A Windows setup that is short of time skips the proof of its installed files instead of running into its time limit.
  The worktree works without the proof, but storage cleanup then keeps it.
  A repeated setup there refuses to replace files it can't verify, so run `vp i` instead.
  A retry also cleans up a recognized `.t3/setup-stage` from a completed or failed run.
  Keep `.t3/setup-stage-cleanup` with the stage. It identifies the directory and tells setup whether to resume removal or leave it alone.
  Storage cleanup holds the worktree while a stage remains.
  Setup reports why it keeps a stage when it can't confirm ownership or an installer may still be writing.
  Before moving a stage or a `setup-owner-<pid>` directory aside, verify the setup process and its child installers have stopped and preserve any files you need.
  If `.t3/setup-install-in-place` blocks a retry, verify the same processes have stopped, move the named marker aside, and rerun setup.
- **A stale worktree.** A work order can name a commit newer than the worktree's base. Run `git fetch origin` and `git log --oneline HEAD..origin/main -- <files>` first, and rebase before designing.
- **Branch names.**
  A worktree starts on `t3/<id>` and CodeShip renames it to `cs/<slug>`; read `git branch --show-current` before deleting.
  A hook blocks `git checkout -- <file>` and `git branch -d`; use `git branch --delete`, and set `--set-upstream-to=origin/main` first when the main checkout's HEAD lags and refuses a merged branch.
- **Windows bash and `check:changed`.**
  A bash `t3_command_run` finds the system Node before the Vite+ shims.
  `check:changed` and the landing script put the shim folder first for themselves and go on with the pinned Node (`.github/scripts/pinned-node.cjs`).
  A landing that cannot stops before it takes a slot or a turn.
  For any other command, or when the folder is not on PATH at all, start with `export PATH="/c/Users/<user>/AppData/Local/vite-plus/bin:$PATH";`.
  `vp env doctor` prints this machine's shim folder as `Bin dir`.
  Prepending `js_runtime/node/<version>` does not help: `.github/scripts/check-node-runtime.cjs` drops `js_runtime` entries and probes `node` per package through the shims.
- **Scripted edits on Windows.**
  The repo is LF (`.gitattributes` `eol=lf`) and oxfmt reads the working tree, but Python text mode (`Path.write_text`, `open(f, "w")`) writes CRLF.
  Write with `newline="\n"` or `write_bytes`, and check `git diff` for the `CRLF will be replaced by LF` warning after any scripted edit.
- **zsh.** Brace a variable followed by `:` (`"${head}:refs/heads/main"`): `$head:refs` hits the `:r` modifier. `status` is read-only, so use `rc`.
- **Landing on a busy main.**
  The landing merges `agentContextBudget.json` itself (main + yours − base per key); after a conflict on it in a manual rebase, do that sum and run `AgentContextBudget.test.ts`.
  A landing keeps a Mac from idle-sleeping, but closing the lid still sleeps it.
  Land through `t3_command_run` with `timeoutMinutes: 720`; a full check took about 14 minutes.
- **Seeding the dev database.**
  The live database is over the 500 MiB auto-seed limit, so `vp run dev` starts empty.
  `vp run migrate-dev-db --projects 30 --threads-per-project 3` took about 15 minutes on a 5 GB source: start it early.
  Otherwise add a scratch git repo with `node apps/server/src/bin.ts project add --base-dir ../../.t3 <path>` from `apps/server`.
- **Dev server limits.**
  Provider homes sit under `<worktree>/.t3/userdata/providers/...`, so model-backed features fail with "Not logged in": run the prompt builder from a script with `claude -p --model claude-haiku-5-5` and insert results into the dev database.
  Before a test that starts chats, set `defaultModelSelection` to `{instanceId: "devReplay", model: "showcase"}` and disable every other provider instance in the dev `settings.json`.
  No-project threads fail inside a git checkout; copy `.t3/userdata` outside any repo and run `vp run dev --home-dir <folder>`.
  The default Browser panel profile carries so many localhost cookies that Vite answers 431: open with `profileId: "incognito"` and a token from `node apps/server/src/bin.ts pair --base-dir .t3`.
  Stop a `nohup` dev run by the owners of its two ports (`lsof -nP -iTCP:<port> -sTCP:LISTEN -t`) after checking their cwd; the wrapper's PID is not enough.
  Never print a secret file.
- **Replay tests of the timeline.**
  Prompts sent with `t3 thread send` are Agent messages with no "Edit from here"; type the prompt in the composer to test that.
  For the "New since your last visit" divider, open the thread, leave, send another prompt, let it finish, reopen.
- **A component capture without the Browser panel.**
  A temporary `*.browser.test.tsx` importing `~/index.css`, with mocked state hooks and `page.screenshot({ path })` inside the repo (`.t3/capture`), run with `vp test run --project browser <file>` from `apps/web`.
  Delete it afterwards.
- **Preview guest drawing.**
  Fake-based host tests cannot show whether Chromium draws a preview guest.
  Run an Electron main script (`apps/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron <script.mjs> <DesktopBrowserHost.ts> <effect Effect.js>`) that imports the real host, and test both parkings:
  the Mac keeps an inactive webview visible offscreen, Windows and Linux use `visibility:hidden`.
- **Mobile on the Mac.**
  Android emulators work (`device_list`, then `device_open` the AVD); iOS needs Xcode and an Apple ID sign-in, so say iOS was not checked.
  `vp run mobile:install android` needs `JAVA_HOME` and `ANDROID_HOME`; the Device panel needs `ffmpeg` with libx264 and `java` on the server's PATH.
  `open` fails with `DEVICE_IN_USE` while another thread holds the emulator: never close its session, retry with `--wait 120000` (larger values are refused).
  If the emulator is shut down under you (`SESSION_NOT_FOUND`), `device_open` again.
- **The mark.**
  The Angleboat geometry lives only in `packages/shared/src/brandMark.ts` (one path per cut on a 32 grid).
  Both `CodeShipMark.tsx` files import it, and the exporters generate `assets/prod/logo.svg`, each `app-icon.icon/Assets/text.svg` and `apps/mobile/assets/widget/T3Mark.svg` from it, centring the mark by its area centroid.
  Bench a change with `vp run icons:bench` ([Brand icons](./brand-icons.md)), then run `vp run icons:export`, `icons:export:android` and `icons:check`;
  `scripts/lib/brand-mark.test.ts` fails when a generated SVG is stale or the path is copied elsewhere.

## Diagnosing provider and machine failures

- **Only Codex turns fail** with "did not load/resume the conversation within 5 minutes" while Claude works: the shared Codex app-server (`provider-session:provider-instance:codex:shared`) is stuck on dead connections.
  Look in `~/.codex/logs_2.sqlite` (query a narrow range; the file is large) for requests with no response, and check that the provider log's `thread/start` and `thread/resume` ids got no reply.
  `ProviderSessionManager.releaseIfSilent` releases such a session so the retry opens a new process; if the error repeats, look at the network or the account.
- **`model_not_found` "not supported when using Codex with a ChatGPT account"** usually means the Codex CLI is too old for the model.
  Compare `cliVersion` in the `thread/start` result (or `cli_version` in the first line of `~/.codex/sessions/.../rollout-*.jsonl`) with the latest, and probe with `CODEX_HOME=<instance>/shadow <codex binary> exec ... < /dev/null`.
  A running app-server keeps its old binary until it restarts.
  Never change the user's model pick, and change settings only through CodeShip's tools.
- **Evals** run on the Codex subscription: set `CODEX_BIN` to the managed binary (`~/.t3/tools/codex/<version>/bin/codex`) and `CODEX_HOME` to the instance's `shadow` folder. Never copy an `auth.json` (two copies sign each other out).
- **Another machine's database.**
  Delegate a read-only task there (`delegate_task` with `target.environmentId` and a `projectId` that exists on that machine) whose brief holds a complete script opening `statev2.sqlite` with `new DatabaseSync(path, { readOnly: true })`.
  Events are in `orchestration_events` (`aggregate_kind = 'thread'`, `stream_id`, `sequence`, `event_type`, `occurred_at`, `payload_json`), not the empty `orchestration_v2_events`; effects in `orchestration_v2_effect_outbox`.
  Keep output short, and query a live database by sequence range: a full scan of a 17 GB one times out.
