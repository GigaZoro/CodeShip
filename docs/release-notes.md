## 2026-12-28 — Git trace reader test accepts Apple Git 2.50

- Fixed a test failure in the Git trace reader on macOS with Apple Git 2.50, where the binary's `files-backend $GIT_COMMONDIR` description string was flagged as an unrecognized environment variable. `GIT_COMMON_DIR` remains guarded.

## 2026-12-28 — Migrations run the query plan tests

- Maintainers: `check:changed` now runs the server's query plan tests when a migration changes, because a new index can move an unrelated read to itself.

## 2026-12-28 — Recovery checks stay fast on large histories

- The check that restarts chats after a usage limit again reads only the failures a limit caused. Since v2026.1228.8, this check and the ones for signed-out accounts, lost connections and account limits also read every failed tool call in the history.

## 2026-12-28 — Auto evaluations distinguish workers from reviewers

- The tool-use evaluator now checks which worker and reviewer actually started. A rejected request no longer earns credit for a review, and a high-end reviewer can follow an economical worker without invalidating the worker's result.

## 2026-12-28 — The browser tab's dialog test no longer fails on slow machines

- The tests for questions a page asks in a streamed browser tab now use the app's real layout. Without it the question pushed the page apart, the tab reconnected, and the question was gone before a slow Windows machine could answer it. The app itself did not have this problem.

## 2026-12-28 — Faster failure capture audits

- `t3 report-failure --audit` now samples failures across the full seven-day window, even when thousands of large tool results arrive after a failure.

## 2026-12-28 — Checks that list the repository's files run when any of them changes

- One check failed in every full Windows run because a new server test was missing from a list it keeps, and nothing ran that check before the change landed. The test is on the list, and a change to any test file now runs the check first.
- Two checks that list the repository's files are now chosen by the same rule they list by, so a new, deleted or hidden file, such as one in `.github`, no longer slips past them.

## 2026-12-28 — Auto recognizes new Opus releases sooner

- Auto can select a new Opus version as soon as Claude Code reports it, including on Amazon Bedrock and Google Vertex AI, even before the built-in model list updates. Explicit version choices stay pinned.
- Choosing Default reasoning on a model that only Claude Code reports no longer stops the turn with an error.

## 2026-12-28 — Telling whether recorded Git commands only read

- CodeShip can now judge a record of Git commands: it says "only read" when every command did, also when a variable such as `GIT_SSH_COMMAND` or `GIT_CONFIG_GLOBAL` could have made a harmless command do more.
- Nothing uses this yet. A later change records the Git commands of chats without a project and lets those that only read settle.

## 2026-12-28 — Maintainers: replaced test caches no longer fill the disk

- `check:changed` starts a new shared test cache each time the current one reaches 1 GiB, and kept every replaced one for three days. On a busy server that held about 45 GB that no new run could use. A replaced cache is now removed 13 hours after its last run started, when no run can still be using it.

## 2026-12-28 — A failed upgrade test keeps its logs

- Maintainers: when the upgrade test fails in CI, the job now uploads the server's logs and trace and the agents' records. The test setup used to clear the setting that names their folder, so nothing was ever uploaded.
- The test now says why a resumed agent has no tool list, and a new check fails when the setup clears a setting a workflow gives its tests.

## 2026-12-28 — Worktree cleanup tests use native macOS tools automatically

- Tests that import worktree release or storage cleanup code now run outside the macOS file tracker. Contributors can add or rename these tests without updating a separate list that could break CI on every platform.

## 2026-12-27 — T3 Connect retries a failed sign-in load

- If T3 Connect fails to load at startup, the desktop and web apps can reload once after five seconds. If you're offline, the retry waits for the network to return.
- The app skips the reload when it detects activity, including previews, recordings, uploads and one-time sign-in links. **Retry T3 Connect** stays available.

## 2026-12-27 — Steadier Windows checks

- A server test no longer fails when a busy Windows machine starts its SQLite worker slowly, and lint now stops new tests from waiting that way.

## 2026-12-27 — Auto keeps the reset time for background work

- If a verified account runs out of quota just before a scheduled task or a delegated result starts, CodeShip records the affected model or account and its known reset time. Automatic recovery can then wait for that reset or use another eligible account when switching is enabled.
- When the provider gave no reset time, CodeShip no longer shows its own estimate as the reset, and background turns that stop on the limit no longer make it last longer.
- An account whose sign-in could not be renewed for a moment is tried again instead of being reported as out of usage.

## 2026-12-27 — Auto chats accept messages again after a silent compaction

- When Auto compacted an idle chat on another account, every later message in that chat was refused with "Auto needs a verified route for this account and model". Messages and scheduled continuations now stay on the account the compaction moved to.
- A message to an Auto chat keeps the mode its agent switched to, instead of going back to the mode the chat started in.
- Picking Auto again in a chat that already uses it, or while editing a queued message, no longer leaves messages waiting for **Resume**.
- An independent review now avoids the provider that did the work, even when a queued message is set for another provider.
- After Auto continues a chat on another account by itself, a message sent from a phone no longer takes that chat off Auto.

## 2026-12-27 — More accurate Claude API credit holds

- CodeShip can price known Claude models before the first price download completes. It checks for new prices when a model is missing and keeps the grant blocked while any cost is unknown.
- A damaged history record affects only grants whose history could include it. A meter error no longer shows the grant cycle end as a recovery date.
- One-time tasks waiting for credit can resume when metering recovers or billing is confirmed, even if the balance label stays the same.

## 2026-12-27 — Settle unchanged worktrees on the first turn

- Agents can settle a chat on its first turn without running a check when Git confirms the worktree is clean and matches its starting snapshot.

## 2026-12-27 — Check approval before publishing to main

- CodeShip stops a landing if the code differs from what an independent reviewer approved. A clean rebase keeps its approval when Git proves the change is identical.

## 2026-12-27 — More reliable conflict checks while waiting to land

- Queued landings report when Git cannot check for conflicts and try again while waiting. Conflict and worktree overlap checks now have time limits.

## 2026-12-27 — A busy machine no longer fails tests that ask the system about processes

- CodeShip gives the system tools that list processes and open ports a few seconds to answer, and carries on without the answer when they take longer. Some tests ran under the same limit, so a busy Mac could fail them: one stopped a landing of five finished changes after more than three hours. Those tests now wait for the answer, and a new check refuses a test that would bring the limit back.

## 2026-12-27 — Main no longer stays red when GitHub has no free Mac

- The job that prepares the macOS Codex package on main is restarted by itself, for up to 24 attempts, when GitHub gives it no machine. Before, main's checks stayed red until somebody restarted it, and CodeShip refused to start new work on the repository meanwhile.

## 2026-12-27 — "Message not sent" says why

- The notice for a failed message now gives the reason when you had already typed a new draft or left the chat, names the chat you left, and links back to it.
- When several messages fail in a row, each keeps its own notice and reason, also after you left the chat, so you can still copy every one. The same holds for prompts sent to several models at once: each one that fails keeps its own reason, **Restore prompt**, **Open thread** and **Allow retry**.

## 2026-12-27 — Preview browser updates Chrome Headless Shell to 159.0.8154.112

- Updated the downloaded Chrome Headless Shell binary and checksums from `158.0.8127.88` to `159.0.8154.112` for December security fixes (backported from upstream T3 Code `2c4daef530c`).

## 2026-12-27 — Double-pressing Cmd+Q no longer bypasses Hold to Quit

- Fixed the desktop quit shortcut handler to use a monotonic clock (`performance.now()`) and only trigger immediate quit on a quick second press when double-click confirmation mode is active, not in Hold to Quit mode or after a backward clock correction (backported from upstream T3 Code `d9d09384640` and `60c37975270`).

## 2026-12-27 — Fresher server test timings

- The server test duration table now uses current Windows and Linux measurements, so test shards are balanced on recent timings.

## 2026-12-27 — T3.CodeShip says when security software stopped it

- When security software on a Mac force-stops T3.CodeShip, the next start names the program and the time in a notice and under **Settings → Maintenance → Diagnostics → Why did it die?**. Before, the app just disappeared and the start was recorded as a crash.
- Commands lost in such a stop report their result as unknown, not failed. The thread is told to check what the command did before it runs it again.

## 2026-12-27 — Server tests no longer depend on the internet

- A server test that tries to reach the internet now fails and names the address, instead of passing or failing by whether this machine is online. The tests for Auto account checks no longer ask the real network.

## 2026-12-27 — More reliable Ubuntu builds

- CI and release builds now fetch Ubuntu packages without contacting unrelated package servers that can block a build during an outage.

## 2026-12-27 — Upstream sync skips package suites already covered by step 7a

- The receipt of a passed `vp run check:changed` lists every test file that passed or was skipped on that machine, as the test runner itself reported them. After step 7a, `node scripts/upstream-sync.ts suites <package dir>...` reads that list and skips any package already covered at the same commit and base instead of re-running its full suite.
- Packages with uncovered tests run through `vp run check:changed --suites` on the shared slot budget with a 120-minute default timeout for `apps/server` while renewing the sync lease.

## 2026-12-27 — Worktree handoffs and status checks below Full access skip repository hooks

- Threads running below Full access no longer execute Git repository hooks during worktree handoff fetch, creation, rollback, post-handoff status refresh, or worktree status checks. The thread's access is read as each Git command starts, so work still waiting when a thread leaves Full access runs no hooks either (backported and extended from upstream T3 Code `b2b382bec757`).

## 2026-12-26 — Backfill stored Read-image bloat online and in `t3 doctor`

- Existing CodeShip databases now strip unserved Read-image base64 bytes from `orchestration_v2_projection_turn_items` and `orchestration_events` (including active chats) during background maintenance (`compacted-at-v3`) and offline `t3 doctor --fix`, with durable resumable cursors and in-place incremental vacuum when full `VACUUM` is not required.
- `t3 doctor` reports `unstripped tool images` bytes and recommends database space reclamation when unstripped payloads are detected.
- Hardened cold-thread retention and image backfilling with exact payload/tombstone conflict guards, short reader-snapshot byte budgets across pauses and conflict rereads, `json_valid` protection for deeply nested (>1,000-level) JSON, and key-exact SQL candidate matching.

## 2026-12-26 — Group active chats by workstream

- On web and desktop, turn on **Group by workstream** in the sidebar filter to see related active chats together. Your own folders stay in place, and you can switch back at any time.
- New chats can pass a clear Azure Boards reference on to their children. Explicit and inherited work keys keep priority. Cut-off numbers and conflicting links no longer supply a key.

## 2026-12-26 — Faster failure ledger commands

- `t3 failure-receipts` and `t3 report-failure` now start without loading the rest of the command line, so incident monitoring no longer times out waiting for them on a busy computer.
- Reading the failure ledger no longer creates folders, changes permissions or removes old uploads in the T3.CodeShip home.

## 2026-12-26 — Commands on a Mac no longer show an error that is not theirs

- About one in two thousand commands CodeShip ran on a Mac printed a line such as `ls: child setpgid (737 to 737): Operation not permitted`, although the command had worked. The line came from the shell CodeShip starts commands through, and it no longer reaches the command's output. Git was the only command whose output had been cleaned of it.

## 2026-12-26 — Claude subagents and scheduled chats start with fewer tokens

- Claude chats nobody types in (subagents, delegated tasks, scheduled chats, chats an agent launched and workflow steps) now start without the Claude Code tools made for a person at the chat: artifact pages, question cards, self-paced wake-ups and Claude Code's own workflows. In a measured start the first request went from about 48,600 to 37,700 tokens, and every later request in the chat is smaller by the same amount.
- Chats with Ultracode on keep Claude Code's workflows. Chats you start yourself and your forks keep every tool.

## 2026-12-26 — Idle chats with pushed branches give back their repository slot

- An idle chat that committed to or pushed more than one branch is now parked once a remote holds the latest commit of each, under any branch name. Before, a second branch that had not reached the default branch and had no pull request kept the chat active and its repository slot taken for as long as it stayed idle, although nothing could be lost.
- A branch no remote holds, or a remote that cannot be read, still keeps the chat active, and the chat is checked again every hour. The reason names the branch, or says what could not be read.
- Settling a chat as finished is unchanged: each branch still has to reach the default branch or be covered by a pull request.

## 2026-12-26 — More accurate run history after a retry

- If a provider rejects a prompt before receiving it, CodeShip keeps the start time from any earlier attempt that ran. A rejected first attempt stays unstarted.
- After a server restart, CodeShip can still report interrupted background work when it cannot confirm that the provider received the message.

## 2026-12-26 — New messages take priority over a held resume

- When you continue a chat while an earlier resume is waiting for a repository slot, CodeShip cancels that resume so it cannot interrupt your new message or leave the chat showing an error.

## 2026-12-26 — Agent browser tabs stay quiet on your desktop

- Files an agent's browser tab downloads no longer open Finder or File Explorer or land in your Downloads folder. A download you start yourself in that tab still does.
- An agent's browser tab no longer asks you where to save a file, and a window its page opens waits until T3.CodeShip is in front and never takes the focus.
- An upload button the agent clicks no longer opens a file picker on your screen, however late the page asks for the file. One you click yourself still does; click it again if the page was still busy with the agent's input.
- Tabs an agent opens start muted. Unmute one from its tab menu when you want to hear it.
- What an agent plays in a tab of yours stays silent until you click or type in the page. Sound that was already playing goes on until the agent opens another page there.
- Keys an agent presses in a page no longer trigger T3.CodeShip's own shortcuts or move your focus, and its right-clicks no longer open a menu on your screen.
- An agent's page no longer puts message boxes, permission questions, certificate warnings or passkey prompts over your work. Use the tab yourself, or press Reload in it, to be asked.

## 2026-12-26 — Agent tasks wait for a free repository slot

- When a repository is full, ordinary local agent requests through `delegate_task`, `t3_thread_launch` with a message and `create_threads` with prompts return `queued` and explain why. Work starts automatically as slots open. You can check a delegation with `task_status` without submitting it again.
- If a restart or network failure interrupts a launch before its provider accepts the prompt, automatic recovery gives the slot back, waits in line again and checks memory before starting. It reuses any worktree already prepared. Once the provider accepts a prompt, a later failed attempt keeps that slot.
- Your own message, **Send now** or **Resume** skips the slot and memory waits. If an update delays your choice, only your latest selection goes ahead when the pause ends. Stopping, cancelling or letting an agent edit that message clears the choice. If you interrupt worktree setup, retry setup or choose a workspace before resuming.
- Priority blockers still reserve a place and wake the caller to retry. Launches without a message still need a free slot. Failed checks on main can still block new work, and a linked machine can decline a request so the sender can place it elsewhere.

## 2026-12-26 — Worktree reviews wait for setup

- Reviewers on this machine or a linked machine wait for setup to succeed at the requested commit. If setup fails or its result is unknown, the parent gets a failure before the reviewer starts.
- Restoring a missing review checkout uses the original commit and checks permission before running setup again.

## 2026-12-26 — Schedule research without waiting for a coding slot

- Agents can set a passive intent on scheduled tasks, including shared tasks. Their chats can start when the repository is at capacity and settle without a test receipt when the worktree is clean. Disk, memory, usage and live-run limits still apply.

## 2026-12-26 — Shared reviews explain missing verdicts

- When a shared checkout changes during review, the reviewer gets instructions to report the problem and the coordinator sees why the verdict could not be recorded.

## 2026-12-26 — Stop storing duplicate Read-image base64 bytes in SQLite

- File-read tool outputs that already preview from disk via `viewedImagePath` no longer store unserved base64 image payloads in `statev2.sqlite`, MCP App image outputs use one canonical idempotent bounding rule across storage and detail delivery, and work-log inspectors skip redundant `tool-output-image` asset requests for disk-backed items.
- Online incremental vacuum now reclaims up to 4,096 pages per minute (~22.5 GiB/day) in small batches without starving writers, and the server logs monotonic-clock-deduplicated warnings when 7 days of projected database growth would exhaust free volume space or when the free-space check fails.

## 2026-12-26 — Threads report setup failures after storage recovers

- If setup fails while the server cannot read the thread, the failure now appears when access returns. The thread no longer gets stuck preparing the workspace.

## 2026-12-26 — The Node version check says how to fix a wrong Node

- When `vp run check:changed` finds another Node first on PATH, its error now names the PATH fix and the documentation section with the exact command.

## 2026-12-25 — Old Antigravity chats take far less disk space

- CodeShip now tidies the conversation databases that Antigravity leaves behind when a chat ends. Each one could keep up to 32 MB of leftovers for good, and two computers had collected 9 and 12 GB. The conversations themselves stay as they were.
- The first tidy-up starts ten minutes after CodeShip does, and it repeats every hour.

## 2026-12-25 — Browser steps say why they stopped

- When a chat's click, typing, hover, choice or upload in a page runs out of time, its answer now says whether the element was ever found, and that nothing was done if it was not. Before, most of these answers said only "timed out", and a click on a missing element was told it "may have happened".
- An upload that finds no file field tells the chat to click the page's upload button first.
- Waiting for a page names the conditions that were still not true.
- A chat can give a page script up to 60 seconds. Before, every script stopped after 15 seconds.

## 2026-12-25 — A retry says when Claude did not answer

- When Claude gives no answer and CodeShip shows that it is trying again, the message now reads "Claude did not answer." or names the error number. Before, it read "Claude API unknown."

## 2026-12-25 — Tools keep working in chats older than an update

- In a chat started before an update, a tool whose answer changed with that update could be reported as failed although it had done its work. Starting a long command was one of them: the agent saw an error while the command was running. Agents now always get the answer.

## 2026-12-25 — Linked computers' answers are read in full

- Asking a linked computer for its models, seats or tasks no longer fails when that computer leaves out a value it does not know. Before, CodeShip refused the whole answer and told you to update one of the two computers, although both were up to date.
- A linked computer's refusal keeps its details in the same case, such as whether the request had already run.

## 2026-12-25 — Linked issues no longer keep Azure DevOps busy

- The state shown for issues linked to your chats is now read for many issues at once. Before, CodeShip read every linked issue in full, one by one, and those reads could keep everything else waiting.
- Linking an issue, opening a pull request or opening a work item in an Azure DevOps project should now fail far less often with "Azure DevOps did not answer in time".
- When you open or change an issue, its row in the sidebar and in the thread details changes with it.
- An older server still shows the title of a linked issue, but its state appears only after that server is updated.

## 2026-12-25 — A missing issue says where it was looked for

- When an agent asks for an issue number that the project's GitHub repository does not have, it now gets "GitHub could not find the requested issue" with the repository that was asked, and the advice to pass the full link for an issue kept elsewhere. Before, it got "The GitHub issue request failed" and tried again.
- A link that names the wrong Azure DevOps project now answers with the project that holds the work item and its correct link.

## 2026-12-25 — An automatic update holds scheduled chats for 75 minutes at most

- Fixed scheduled chats and agents' results that waited half the night. An automatic update that found the machine busy held every start that no person made for up to four hours, until the last chat finished. It now waits up to one hour, plus 15 minutes for background work, and then installs. A chat it interrupts resumes after the restart, as before, and messages you send still start at once.

## 2026-12-25 — A delegated Claude chat can wait for a workflow it started

- When a delegated Claude chat starts a workflow and needs its result, it can now keep its run open until the workflow ends. The chat that delegated the work gets one final answer instead of an unfinished one first and the real one later.
- When Claude asks to wait for work it did not start in that turn, the refusal now says why and what to do instead.

## 2026-12-25 — Antigravity chats that start together on one account both open

- When two Antigravity chats on the same account started within a few seconds of each other, one of them could fail before it did any work, with "Antigravity could not read its MCP tool files. Check the Antigravity profile folder permissions and sign in again." Nothing was wrong with the permissions or the sign-in: the other chat had just removed a tool file that it does not use from the folder the two share. CodeShip now goes on to the next tool file. If the tool file it checks is there but cannot be read, the chat still stops with that message.

## 2026-12-25 — Faster failure-capture audits on large databases

- `t3 report-failure --audit` now runs through targeted partial and covering SQLite indexes and evaluates each failed delegate's turn-item lookup at most once via materialized CTEs instead of scanning large history tables or reparsing `payload_json` blobs, preventing 15-second audit timeouts on multi-gigabyte databases and speeding up live subagent failure triggers.

## 2026-12-25 — Limited chats no longer wait beside an account that only needs a tool sign-in

- With **Switch to another account, else resume when the limit resets** on, a chat out of usage now continues on an account that must sign in to an MCP server again (such as ThreadPage) when no other account has plan usage left. It runs there without that server's tools. Before, the chat waited for the reset: a chat on a named account offered that account under **Continue on**, and an **Auto** chat waited without saying why.
- Accounts whose sign-ins are in place still come first, on any provider the chat may use. Plan usage behind a tool sign-in now comes before prepaid credits.

## 2026-12-25 — Loop-guard stops tell the next turn the guard stopped it, not the user

- When CodeShip's loop guard stops a run (tool-call cap, turn cap, or thrash circuit breaker), the first turn that follows now receives a server note explaining that the loop guard stopped the previous run, not the user, naming the cap, count, and any calls that were in flight so the agent continues instead of waiting for confirmation.
- Lost background-work notices now report `Stopped by loop guard` when the loop guard ended the agent process, keeping `Chat stopped` exclusively for user Stops.

## 2026-12-25 — Automatic resets always respect the wait for a plan reset

- **Redeem usage resets automatically** no longer spends a banked Claude or Codex reset when the limit's plan reset is within **Wait at most N hours for a plan reset** (48 by default). Before, it still spent one that was about to expire. That reset may now expire unused; **Use reset** still spends it by hand.
- The same wait now decides for banked 5-hour resets: with a wait shorter than 5 hours, one can be claimed when the 5-hour limit resets later than that.

## 2026-12-25 — Landings watch upstream sync leases and wait outside the queue

- Maintainers: `landing-turn.cjs land` now watches `refs/heads/landing-lease/sync` across local checkout slot waits, pre-wait checks, Windows checks, speculative checks, queue waits, and under-turn checks, stopping overlapping work promptly and releasing any slot, queue entry, or turn.
- Maintainers: instead of failing immediately with `sync-lease` while an upstream sync holds overlapping paths, `land` now waits outside `main`'s queue, warm checkouts, and worktree lock for up to four hours awake (`phases.syncLeaseWait`, carried across `rebased` relaunches), then rebases onto fresh `main` if needed and resumes automatically. No change to the app.

## 2026-12-25 — Unified MCP SSE response decoding and differential conformance corpus

- Unified MCP HTTP/SSE response decoding across linked environments (`PeerMcpClient`), the ACP stdio and MCP-over-ACP bridges, and provider test harnesses onto `effect/encoding/Sse` with shared total-byte caps, strict single-leading-space stripping, JSON-RPC request-ID matching, and retryable WHATWG EOF truncation handling.
- Fixed the standalone Pi MCP extension's inline SSE/JSON decoder to handle multi-line `data:` events, enforce byte caps, ignore interleaved server `ping` requests, and match replies by JSON-RPC request ID.
- Added a shared WHATWG/MCP differential conformance corpus exercising all MCP SSE consumers over identical hostile-stream fixtures.

## 2026-12-25 — Setting up a worktree on Windows installs the dependencies once

- On Windows, setting up a new CodeShip worktree always installed the dependencies twice: the first copy was thrown away without a word, because pnpm records full paths there and the setup would not move them. On a busy computer that could take more than 30 minutes, and the chat failed with "Worktree setup timed out". The setup now moves those paths and keeps the first install.
- When the setup can't use its first copy, it now says why before it installs again.
- The last check of the installed files stops while the setup still has time to finish, so it can no longer make the setup time out.

## 2026-12-25 — Shared host check-slot pool, priority sync checks, and resilient test-cache publishing

- Maintainers: `vp run check:changed` now sizes its shared slot-file pool from one host-level ceiling (`check_slots.max_workers` or total host memory and cores) instead of each process's cgroup `availableMemory()`, while keeping per-run concurrency as that run's own worker cap and removing a duplicate stale-temp-dir sweep.
- Maintainers: leased `upstream-sync check` runs now set `CHECK_CHANGED_SLOT_PRIORITY=1`, prioritizing their slot waits ahead of ordinary checks without preempting under-turn landings, blocking free slots while running, or enabling landing fail-fast.
- Maintainers: a mid-run input difference during `check:changed`'s periodic 15-second test-cache publish (such as a test's short-lived scratch executable) now holds back only that publish and resumes on later clean checks; only the post-test comparison decides whether to discard the test step.

## 2026-12-25 — A command cut off while CodeShip was closed is no longer reported as timed out

- When CodeShip was closed or killed and started again only after a background command's time limit, a command that had ended in between was reported as "Timed out and was stopped", as if it had hung. CodeShip now looks at the command's process first, reports it as ended without an exit status, and counts it with the other commands lost at that moment. A command that still runs past its limit is stopped and reported as timed out, as before.

## 2026-12-25 — App tests no longer run your own 1Password command

- Maintainers: on a Mac, an app test that brings its own fake `op` command could run the real 1Password one instead, ask you to unlock it, and fail while it waited. App tests now always run their own commands first, whatever your shell profile does.

## 2026-12-25 — The SSH connection tests pass on a busy computer

- Four tests of the SSH launch failed whenever the computer was busy, so an unrelated change could fail its checks after hours. They waited out a minute of the remote computer's clock, and every fake second started about ten programs. Those commands now run inside the script under test, and a wait that took over 30 seconds takes under 6. The test that repaired an installed runtime 11 times in a row is now eight tests of their own, for the SSH runner and for `install.sh`. No time limit was raised, and there is no change to the app.

## 2026-12-25 — An edit to a labelled field runs the app tests that use it

- Maintainers: the check before landing now also finds a field by a label or heading tied to it (`htmlFor` or `aria-labelledby`), so an edit to that field runs the app tests that use it.
- Maintainers: a new lint rule, `t3code/no-raw-disabled-state`, reports a scenario, or a test in `apps/web/test`, that reads whether a control is disabled from a selector, a property or an attribute. Use `toBeDisabled()` or `toBeEnabled()`, which read both ways the app disables a control. Two scenarios that still read one way now use them.

## 2026-12-25 — Agents get a much shorter `orchestrator_capabilities` answer

- `orchestrator_capabilities` no longer sends the log of recent admission decisions or the parked slots of silent machines unless an agent asks for them. Across 400 answers recorded on one machine, this leaves 48% of the bytes. Calls with `usage: true` keep 54%, because the usage meters stay.
- To see why a start waited, call it with `view: "full"`: it adds `capacity.recentAdmissionDecisions` and `capacity.parkedImplementationSlots`. `view: "routing"` leaves `capacity` out. An older linked machine refuses `view`, so leave it out for that machine.
- Each answer now carries `generatedAt`, the UTC time it was built. Accounts turned off in Settings stay in `providers`, marked `enabled: false` and without their models.

## 2026-12-25 — A chat that starts while the server is stopping runs after the restart

- A chat that started while the server was already stopping, for example for an automatic update, was lost: it failed with "Worktree setup cancelled." although nobody cancelled it, or ended as "Server shut down", and the restarted server did not pick it up. A scheduled task that came due during an update could lose its run that way. When chats continue after an update, which is the default, the restarted server now sets such a chat up again and sends its message. A setup that you cancel yourself still ends as cancelled.

## 2026-12-24 — Checks before a review finish sooner and are no longer cut off

- Maintainers: `vp run check:changed` ran its tests one file at a time on a computer without a machine check policy, even when nothing else was running, because its own quick checks still held the other places when the tests started. The tests now wait for those quick checks and then use every free place. Replaying the times of earlier runs, two places take about half the time and four about a quarter (AB#18946).
- Maintainers: a check before a review stopped its tests after at most one hour, so a long but healthy run failed without a failing test. It now has the same three hours as a check during a landing (AB#18944).

## 2026-12-24 — A test no longer hangs when its temporary folder is briefly in use

- When a test's temporary folder could not be removed at once, because a process was still writing into it or Windows still held a file, the next try waited on the test's own clock, which stands still while a test finishes. The test then hung until its time limit and could fail a landing hours in. The next try now waits in real time.
- Two tests of the Claude CLI's leftover jobs could hang until their time limit on a busy machine: a job that was stopped before it had opened its signal pipe left the test waiting for ever. They now let the CLI go only once the job is known to run and has been seen.
- Two tests of replaced theme folders could wait on themselves for ever on a busy machine, and three more waited for the system to report a saved file. All five now report their own saves, so a slow machine cannot fail them.

## 2026-12-24 — A composer test no longer fails at random on a slow Windows runner

- Some message box tests pressed End or an arrow key right after focusing the editor. On a slow machine the editor could put the caret back where it was before it noticed the key, so the test failed and held up unrelated changes. Those tests now let the editor finish focusing first, and a new lint rule, `t3code/require-settled-editor-focus`, rejects a browser test that skips that step. No change to the app.

## 2026-12-24 — A subagent that only plans no longer counts as done

- A subagent asked to implement or fix something could print its plan, end its turn without changing anything, and be reported to its parent as completed. The work items it had started then stayed active with nobody working on them. CodeShip now asks such a subagent once to carry out its plan. If it still delivers nothing and names no blocker, its task is reported as stopped with the reason `no_progress` and the work items it left active, so the parent can act. Research, review and plan-only subagents work as before. (AB#14160)

## 2026-12-24 — Evals say why they cannot use a Codex login

- An eval that could not use your Codex login stopped with "No eval provider is available", whatever was wrong. It now names the Codex home it tried and the reason: the home is signed out or does not exist, its model provider takes no OpenAI sign-in, or `codex` was not found, could not be started or did not answer in time. The eval guide also says that an account connected with ChatGPT in T3.CodeShip has no login the evals can use, and how to sign in to a home of its own.

## 2026-12-24 — A relay client left by a crashed server is always stopped

- On Linux a process that has just started shows no command line for a moment. When T3.CodeShip recorded a relay client in that moment and then crashed, the next start did not recognize the client and left it running. T3.CodeShip now waits until the command line is there before it records the client.
- A desktop test had the same weakness and could stop an unrelated change from landing on a busy computer. It now waits until its helper programs run.

## 2026-12-24 — A changed button is tested before it lands

- The Refresh button on an issue stays focused while it works, since an earlier change, and two daily app tests still looked for the old state, so the daily run failed. Both tests now check the state people and screen readers get.
- The check before landing now also runs the app tests that use a control, such as a button, whose behavior a change edits. Before, it ran them only when a change added a label, so a mismatch like this one showed up a day later.

## 2026-12-24 — The code check catches a folder link that breaks tests on Windows

- A test that linked a package's whole `node_modules` folder passed on macOS and Linux and failed on Windows, where the packages behind such a link cannot be found. This had happened three times, the last one while a finished change was being delivered. The code check now reports the line on any computer, before a Windows test runs.

## 2026-12-24 — macOS releases sign where a Mac is free

- A macOS release failed after its app was already built if the build ran on GitHub's macOS 15 image, because the app could then be signed only on an Intel image that seldom has a free Mac. New apps are now always signed on the image that usually has one, and the other is asked only if that fails.

## 2026-12-24 — macOS releases wait for a busy disk image

- Packaging the macOS app failed if macOS still held the new disk image open 12 seconds after the first try to eject it, and the release then built the whole app again on another Mac. Packaging now keeps trying for almost three minutes.

## 2026-12-24 — When a macOS release asks the second signing image

- This corrects the note "macOS releases sign where a Mac is free". An app that is already built can be signed on either Intel image, and that was so before the change as well. What changed is the first request for a new app: it now always goes to the image that usually has a free Mac. If that image has none, the same release run asks both images, but only while its release is the newest and within three hours of the start of that run. If signing itself fails, the app is built again and goes back to the first image.

## 2026-12-24 — The marketing site builds again after an install of only its own packages

- The commands that install and build only the marketing site stopped before the build with "Cannot find package '@t3tools/shared'". The repository's root config now loads without any workspace package being installed.

## 2026-12-24 — A chat minimap test no longer fails at random on a slow Windows runner

- The test that scrolls up from the end of a chat and checks the minimap's Next turn button could swallow a scroll the chat still had to make. The chat then kept counting itself as at its end, the button stayed off, and the failure held up unrelated changes. The test now scrolls the way a reader does. No change to the app.

## 2026-12-24 — Ctrl+C on a test run also stops the test run it started

- A few tests start a whole test run of their own. On macOS and Linux, interrupting the outer run left the inner one going and its temporary folder on the disk. Now both end with the outer run.
- The web test of failed scripts keeps its fixtures inside the checkout, so on Windows it no longer depends on which drive holds the temporary folder.
- The check that every package explains its test timeouts now fails on a test project or a config option it cannot read, instead of passing it.
- The lint rule against linking a whole `node_modules` folder also reports a path read with `await` or `yield*`, one that ends in a separator, and a link to `node_modules/.bin` or to a scope's folder.
- An edit to a file that others only start by its path, such as the process behind these inner test runs, now selects their tests too. The upstream sync leases such files the same way.
- When `CODEX_HOME` holds a `~` that no shell expanded, the evals say so instead of advising to create that folder.

## 2026-12-24 — A check that is already running moves up when its turn to land comes

- While a change waits to land, its checks start early. When its turn came, those checks got more processor time but still queued behind other chats' checks for a place to run tests, so everyone behind them waited too. They now go to the front of that queue as soon as the turn arrives. The landing report also shows how long a landing waited for a test place during its turn.

## 2026-12-24 — Three server tests give the right answer on a busy Mac

- The check that a server path makes no blocking disk call missed every SQLite call on a Mac, because SQLite names a database by its real path and a Mac's temporary folder is a link. It now matches both names.
- The folder watch tests counted a probe too many when macOS reported their own new folder late. They no longer listen to real file events.
- The test of a large change set reached its time limit on a Mac. It now uses fewer files with longer names for the same amount of text.

## 2026-12-24 — Failed background tasks are counted as failed

- On mobile, the button above the composer says how many of a turn's agents and commands are done and how many failed, such as “1 done · 2 failed”, instead of counting failed ones as done. Screen readers hear the same counts.
- On the web, the hover card of a background command without a label shows the same text as its row.

## 2026-12-24 — A busy computer no longer fails the theme tests

- The first theme test loaded all of the theme code inside its own 15-second limit. While other work kept the computer busy, that alone could run past the limit, fail two tests and stop an unrelated change from landing. The code now loads before the limit starts, and so does the code of one other test with the same weakness.

## 2026-12-24 — Ordinary failed tool calls no longer flood fleet failure reports

- Failure reports count a failed tool call or delegate that carries no error code or message as a metric, and so is a background command that exited nonzero or timed out, because the chat that saw it owns it. Before, each one became a separate cause in fleet reports, which kept almost every real failure from being grouped or filed. A command that CodeShip lost or never started still counts as a failure. Other failures without a code or usable message now share one cause for each kind of failure. Failures with a code keep their causes, and capture coverage still counts every receipt.

## 2026-12-24 — The restart test no longer fails when Windows reuses a process number

- The test that crashes and restarts T3.CodeShip in the middle of an agent's turn told agent processes apart by their process number. Windows can give a new process the number of one that just ended, so the test sometimes missed that the agent had come back and reported a failure on correct code. Every test agent now has an identity of its own. Its wait for a restarted server and its cleanup no longer rely on the process number alone either.

## 2026-12-24 — The restart test also passes on a machine that is short of memory

- The test that restarts T3.CodeShip in the middle of an agent's turn starts a real server, and that server held the test's own tasks back whenever the machine was short of memory. The test then timed out on correct code. Its server now ignores the machine's memory.

## 2026-12-24 — A usage page test no longer runs out of time on a slow Windows runner

- The test that opens every usage limit and reset credit by keyboard at phone width did all twelve accounts in one go and used most of its time limit even on a good day. It now runs as one case per provider and still checks every account. No change to the app.

## 2026-12-24 — The tests for waking a chat no longer hang

- About one run in ten of the tests that check how a scheduled wake finds its chat hung for four minutes and failed, so a landing could fail hours in over a change that had nothing to do with it. These tests started real commands with the test's own date and watched them with today's, so every command was stopped as overdue while it was still writing files. Commands are now started and watched on the same clock, and each test checks that its command ended normally.

## 2026-12-24 — A Windows folder check test no longer depends on how fast the runner is

- Two tests of the Windows dependency folder check expected at least four files to be open at the same moment, which a busy runner did not always reach, so an unrelated change could fail. A new test now holds four files until the check itself reports all four open at once, for both reading and removing a folder. A check that opens files one at a time still fails it. No change to the app.

## 2026-12-24 — Desktop test results are reused between checkouts

- A desktop sign-in test left an empty folder in the source checkout. Git does not show empty folders, but the test cache noticed it, so 31 of 37 groups of desktop tests ran again for no reason. The test now keeps its folder in the system's temporary directory.

## 2026-12-24 — Maintenance: app walkthroughs press the right shortcut key on a Mac

- Maintainers: web scenarios that open Find, the file picker and other panels by shortcut, or a terminal link by click, now press Cmd on a Mac. They held Ctrl on every system, so a landing from a Mac that ran one of them always failed (AB#9173).
- Maintainers: a new lint rule, `t3code/no-control-only-shortcut`, reports a scenario or app render test that presses Ctrl alone.
- Maintainers: two of the scenarios that click file links in the terminal got those links from GNU `ls --hyperlink` and now print the same bytes themselves. They called that `ls`, which a Mac does not have, so they failed there with no link to click.
- Maintainers: the scenario that edits a shortcut looks for the label a Mac shows (⌘N, not Ctrl+N), and three scenarios that move the caret with Home or End press Cmd+Left or Cmd+Right on a Mac, where Home and End only scroll.
- Maintainers: the scenario for a terminal whose shell cannot start needs Linux and is skipped on a Mac. `check:changed` there passes a change whose only scenarios are skipped and says so; it still fails when it finds no scenario to run for another reason.
- Maintainers: a scenario switched off with `test.skip` now needs a tracking issue in the comment above it, as other tests do.
- Maintainers: the tests of `check:changed` stop a hung run after three minutes on every system, not after one on macOS and Linux, where a stalled machine failed two of them (AB#10588).

## 2026-12-24 — Checks before landing reuse most web test results

- Every group of web tests compiled the whole app before it ran, which also made each release note count as something the tests had read. So every web test ran again after each landing, and a full check could run out of time without a single failure. Test runs no longer compile the app first, so most web test results are reused after a landing that only adds a release note. In two test files we measured, processor time fell by about a third.

## 2026-12-23 — Auto no longer mistakes a slow sign-in check for another login

- Before a chat on Auto sends its first message, CodeShip also checks that the login it chose is still the one signed in. On a busy computer that check could take longer than eight seconds, and the chat then stopped with "The provider could not start this turn", even though nothing was wrong with the account. It now gets a minute too. A check that still does not finish, or that cannot read the saved login or its plan limits, is retried a few times without sending anything.
- An account that turns out to belong to another login, or that would be paid for differently, is still refused at once.

## 2026-12-23 — Edited tests run on Windows before a review

- Maintainers: `node .github/scripts/windows-tests.cjs <commit>` runs the test files a commit edits on Windows, in one GitHub job. Run it from macOS or Linux before asking for a review. A test that fails only on Windows used to show up when the change landed, after its review was over.
- Maintainers: a landing or an upstream sync started from a shell that sets `T3_WINDOWS_CHECK_PART` still checks the whole change. Before, its check could run one Windows part, and that pass counted for everything.

## 2026-12-23 — A message can no longer void a review that is still running

- When a chat asks another agent to review one exact commit, the verdict only counts if nothing else happens in the reviewer's chat. Until now a follow-up message, an answer to the reviewer's question, or an automatic continue after a usage limit went through and silently voided the whole review. These are now refused with the reason and what to do instead: cancel the review and start a new one. You can still dismiss a reviewer's question, and allow or decline a step it asks about. A review that hits a usage limit stops and tells the chat that asked for it, instead of continuing on another account with a verdict that would not count. A review whose first account refuses to start it still moves to another account, and its verdict now counts.

## 2026-12-23 — A finished task reaches a running Auto chat at once

- When a delegated task or a background command finished while its Auto chat was still working, the message was refused and retried for as long as Auto preferred another account, often until the turn ended. It now joins the running turn on that turn's own account (AB#18198).
- A finished task whose message is still refused after a minute is now logged as an error.

## 2026-12-23 — Auto spends the Claude account that resets first

- With several accounts of one provider, Auto now starts new chats on the account whose weekly allowance resets soonest. Before, it could run on an account with five days left while another account's unused allowance was about to expire.
- Auto can now compare Claude accounts signed in with a setup token on plans that have only a weekly limit. It was waiting for a five-hour reading those plans never send, so it treated every such account as unknown and simply took turns between them.
- Among accounts of one provider, one that has been idle for days is no longer passed over because its last reading is old.
- When an account's weekly allowance has reset while it was idle, Auto gives it the next chat to find out when the new week ends, unless another subscription is in the last 24 hours of its week. Before, that whole week could pass unused.
- Between providers, Auto compares the usage left across all of a provider's accounts, including used-up ones and those running on credits, so choosing the account that resets first does not change how much work each provider gets.
- An account where Auto's last chat failed, or that refused to start one, gets no priority for its week until a chat Auto starts there works or an hour has passed, so one broken sign-in cannot take every new chat. When Auto takes turns between accounts because it does not know their usage, a refused chat now counts as that account's turn.

## 2026-12-23 — A web browser test that does not load says which script failed and why

- When a script of the web browser tests did not load, the run named only the test file and "Failed to fetch dynamically imported module". It now also prints the address of the script that failed, the network error or HTTP status, and what the server answers when asked for it again, so the cause of such a failure can be found from its log.

## 2026-12-23 — The image preview's scroll and zoom test no longer fails by chance

- The browser test for scrolling and zooming an image preview turned the wheel on an image that fits, then zoomed in at once. The browser still had a little of that scroll left and moved the zoomed image by a few pixels, so the test failed. It now checks that wheel last. The app did not change.

## 2026-12-23 — Finished chats settle after later work changes the same lines

- A chat whose commits reached the default branch by rebase or cherry-pick no longer counts as unmerged when a later commit edits, moves or deletes the same work. It can settle, and it stops holding a repository slot that other chats wait for.
- This needs each commit to have arrived on its own and unchanged. Commits that were squashed, or changed to resolve a conflict, can still count as unmerged after such a change.
- A commit that landed and that `git revert` then took back counts as unmerged until it lands again, and so does one the default branch holds only with other indentation.
- Worktree cleanup is as careful as before: it removes a worktree for landed work only while the default branch still holds that work.

## 2026-12-23 — A test that times out says what it was waiting for

- A test stopped by its time limit used to say only that it had timed out, so a run that stalled once left nothing to find the cause with. Its failure now also says how late the limit fired, whether the test's own process was idle or busy, and which programs it had started were still running, with how long each had run and how much processor time it had used.

## 2026-12-23 — The raw agent log keeps every character

- Maintainers: the raw log of an ACP agent's output showed damaged characters where an accented letter, Cyrillic text or an emoji was cut between two pieces of output. The log now shows the text as the agent sent it. The agent's messages themselves were always read correctly.

## 2026-12-23 — Appearance, language and shortcut settings explain themselves

- When a font you choose is not installed or is not monospace, Settings now says why it was not applied.
- The theme editor now points out a color it cannot read. Before, it dropped the color without a word.
- When Reset page puts the language back to its default, Settings now offers the reload that needs. Undo keeps your language.
- In a narrow window, Escape in the settings search closes only the search. Before, it closed Settings.
- Escape while you record a keyboard shortcut keeps the keyboard in the shortcut's row.
- Add theme no longer has an extra, unnamed stop when you press Tab.

## 2026-12-23 — A slow Windows runner no longer fails the Monitoring fix chat test

- One test pressed "Not a fix" as soon as the list of fix chats showed. That button appears only once the app knows what you may do, which can take a moment longer, so on a busy test machine the test failed and turned `main` red. It now waits for the button, and so do the other tests that read a control this way. A new check keeps tests from reading a control before it is there.

## 2026-12-23 — Four busy buttons keep your place on the keyboard

- Pressing Refresh credits in Usage, or Fix root cause, Fix again or Not a fix in Monitoring, from the keyboard now leaves focus on that button while it works. Before, focus jumped back to the page. Extra presses are still ignored until it finishes.

## 2026-12-23 — File permission tests no longer fail on a Mac because of the temp folder

- On a Mac, the check before a landing could run its tests in a folder that belongs to a group your account is not in. The system then quietly drops one permission bit from new files, and tests that copy file permissions failed on code that was fine. The check now gives its temp folders to your own group.

## 2026-12-23 — Checking on Codex no longer fills the disk with half-downloaded plugins

- CodeShip often starts Codex for a few seconds to read your account, models, limits and skills. Each time, Codex also began downloading your ChatGPT plugins, and stopping it partway left the unfinished download in the Codex home folder for good. On one Windows computer this grew to more than 60 GB. These short checks no longer download plugins, even when your launch arguments turn plugins on, and your plugins' skills still show up in the list. Chats keep downloading and updating plugins as before.
- Folders already left in `plugins/.remote-plugin-install-staging` are not removed by this change.

## 2026-12-23 — A refused command retry names only what changed

- Reusing a background command's request ID with a different command or folder no longer repeats both of the earlier command's. The refusal names the settings that differ, the shell and the timeout included.

## 2026-12-23 — Commands keep their working folder

- CodeShip now records the folder a command ran in when the provider supplies it, and keeps a chat open when its list of git commits and pushes was cut or could not be read in full.

## 2026-12-23 — The daily app check for custom model names works again

- The daily run that drives the real app went red on its check that two quick custom model renames are both saved. The provider's own **Display name** field had gained a name for screen readers, so the check found two fields with that name. It now looks inside the model it is editing. Nothing in the app changed.

## 2026-12-23 — Every web scenario runs once a day

- Maintainers: the fork now runs all of its browser scenarios daily on GitHub, so a change that breaks one shows up within a day instead of when someone next runs that scenario by hand.
- Maintainers: the scenario for a `/compact` queued during a turn works again. It now queues the command as a person, because "Send now" is only offered for messages a person queued.
- Maintainers: every browser scenario that had fallen behind the app follows it again. Each step several of them share, such as adding a machine or opening the commit dialog, is now written once, so the next interface change is one repair.

## 2026-12-23 — Reset covers more settings, and Diagnostics and Maintenance keep the keyboard

- **Reset all** in Settings, Maintenance now restores the settings it used to skip, such as Keep awake while agents work, idle thread compaction, language, branch naming and voice. It lists what will change before you confirm, and Undo brings it back. Connections, accounts and your own lists stay as they are. So do the rules for what is deleted and for when chats settle or park, which **Reset page** in Threads no longer changes either, because Undo could not bring back what they had already ended. Change those on their own rows. Voice now has its own page reset too.
- Refresh, Retry, Test and the worktree queue buttons keep the keyboard while they work, and ignore a second press.
- After you cancel or confirm a question, the keyboard returns near the button you pressed, even if that button is now off or gone.
- Pressing Enter in Worktree location or a telemetry endpoint saves it and keeps the keyboard in the field.
- Diagnostics shows whole labels and numbers instead of cutting them, most visibly on narrow screens.
- In Ukrainian, monitor states, retention units and counters such as "3 failed" no longer appear in English, on the web and in the mobile app.

## 2026-12-23 — A Task dropped from a landing is picked up again

- When several Tasks land together and one fails its checks twice, the chat landing them now says whether that Task can start again or which Task it waits for. Before, a dropped Task went back to the backlog and nothing started it again.

## 2026-12-23 — Plugins and MCP servers keep the keyboard on the item you chose

- Pressing Enter twice on Install, Uninstall or Sign out no longer acts on the next plugin or server in the list.
- After a change, a plugin or a removed server stays busy until the updated list arrives, so it never offers an action that no longer applies.
- Adding a marketplace or an MCP server keeps your place in the form while it saves and after a failure. If a server field needs correcting, the keyboard moves to it.
- Escape clears the plugin search, as it does for skills and MCP servers. Before, it left the page. While you compose a word with an input method, as for Japanese or Chinese, Escape cancels that word: search fields across the app keep their text, and the page stays open.
- The arrow that shows where a skill is stored is easier to click.

## 2026-12-23 — A failed commit keeps your message and excluded files

- When a commit fails, for example because a hook rejects it, the commit dialog now opens again with your message and with the files you left out still marked "Excluded", even if the thread details closed in between. Before, a retry could commit files you had excluded.
- Once a commit is made, from the dialog or with the quick button, the next commit starts empty, even if the push after it failed.

## 2026-12-23 — Chats stuck after a failed worktree setup start again

- When a chat's worktree could not be set up, for example because the disk was full, a message from an agent now sets it up again, and so does an agent resuming the chat's queue or sending one of its waiting messages now. The messages that were waiting follow in order. Before, they waited until you pressed Retry.
- Setting the worktree up again takes a repository slot. When none is free, an agent's message waits for one and starts by itself; an agent's resume is refused and told to send a message instead.
- Your own message in such a chat still waits for you to press Retry, and a setup you cancel or stop stays that way until you start it again. A setup you cancelled before this update can start again when an agent sends the chat work.

## 2026-12-23 — A release no longer fails on one refused request to GitHub

- When GitHub answered the request that publishes a release with a server error, the whole release failed, even though every installer was built and signed. If a newer change had already landed, nothing tried that release again. Publishing now waits two minutes and tries once more in the same run, and a try that hangs is ended in time for the second one.
- A release that is already public is never published again, so its downloads stay available when GitHub reports an error after publishing it.
- The other requests that number a release, write its notes and carry the Mac update feed are now repeated for about two minutes. If GitHub refuses to start the Mac build, the release still goes out and the build starts on schedule.
- The action that publishes releases is now pinned to one exact version, so an update to it cannot change how releases are published without a change here.

## 2026-12-23 — A landing no longer stops at one GitHub server error

- When GitHub answered the request to start the Windows check with a server error, the landing stopped, although the change was fine. It now asks again for up to about five minutes, and first looks whether GitHub started the check after all. When a Windows check fails, its failed tests are read the same way, so a short GitHub error no longer hides them.

## 2026-12-23 — Tests no longer fail on a half-written log line

- Some tests start a stand-in agent and read the log it writes. On Linux, a test that looked while the agent was adding a long line could see only its first half and fail with "Unterminated string in JSON", which held up unrelated changes. These tests now read only the lines the agent has finished writing.

## 2026-12-23 — An interrupted landing no longer leaves its checks running

- When a landing or check was cut off and its temporary checkout deleted, the helper that ends its processes could not start, because its own script was gone. The helper stayed for days, and with it whatever the check still ran. It now keeps what it needs in memory, and if ending the processes from outside fails or takes longer than 30 seconds, it ends them itself.

## 2026-12-23 — Maintenance: a change now runs the app walkthroughs it can break before it lands

- Maintainers: `vp run check:changed` runs each web scenario a change adds or edits. It also runs up to ten in all that use a shared step the change edits, or that look for a label the change adds to the app. Before this, such a scenario could stay broken on `main` until the next daily run. On Windows it names these scenarios and leaves them to the daily run (AB#17679).
- Maintainers: the check for labels a change removes now also covers the steps scenarios share.

## 2026-12-23 — A landing from Git Bash on Windows reaches its host again

- Maintainers: a landing that runs on another machine now always starts Windows' own SSH client on Windows. From Git Bash it took the one that comes with Git, which cut the start command short, so the landing failed before its checks began.

## 2026-12-23 — Local checks no longer throw away a passing run while a dev server is open

- The check before a push ignores the `.t3` folder, where a running dev server's agents write their own programs. Before, one new file there made it discard tests that had passed.

## 2026-12-23 — Mac updates wait less for a free build machine

- New versions reach the Mac app sooner when GitHub is short of Macs to build on. Each release now asks all three kinds of build machine at once and uses the first that is free. Before, it asked one, waited about 15 minutes for a refusal, and only then tried another.
- When GitHub has no free Mac at all, the Mac app still stays on the version it has until one is available.

## 2026-12-23 — Messages between chats no longer wait for hours

- A message one chat sends to another now starts right away when the other chat is only waiting for its own background command. Before, it could wait for hours, until you wrote to that chat yourself.
- A message still waiting for a free place now also starts as soon as the chat it was sent to finishes a turn of its own.
- One message waiting for a place no longer holds up messages to other chats that need none.

## 2026-12-23 — Windows checks worktree files in parallel

- On Windows, checking a worktree's files and removing leftover dependency folders now work on many files at once instead of one at a time. They slow down when the disk is busy, and checks running at the same time share one limit, so several worktrees do not overload the computer. A check that stops now says whether it ran out of time or could not run, and what to do about it.

## 2026-12-23 — Tests of linked machines no longer time out on a busy computer

- Some tests of linked machines move their clock weeks ahead, and each of those weeks also ran a check that CodeShip makes every 15 seconds, up to 178,560 times. One test took about 80 seconds for that reason and failed on a busy computer, which stopped changes that had nothing to do with it. Those tests now leave that check out. CodeShip itself still makes it every 15 seconds.

## 2026-12-23 — A file permission test passes in every temp folder on a Mac

- One test of copying file permissions still failed on a Mac when it was started on its own in a temp folder of a group your account is not in. The test now gives its folder to your own group, and the check's tests confirm the group itself.

## 2026-12-23 — Project and Work pages work better with the keyboard

- Pressing Enter in a settings text field, such as the folder Add project starts in or a project's name, saves it and keeps the keyboard in the field. Before, it left the field and you started again from the top of the page.
- Refresh on Manual steps keeps the keyboard while it works.
- Screen readers now find the Back button in the command palette, and it is easier to click.
- While workflows are off, the link on the Workflows page opens the switch that turns them on. Before, it opened a settings page without that switch.
- Choosing "None" in "Show all in" for scheduled tasks now asks whether to hide them from the sidebar.

## 2026-12-23 — Notes for maintainers on Antigravity stalls and eval tests

- Maintainers can read where Antigravity records why a model request stalled, and how to run an eval's unit tests with the project's test timeout. Claude Code no longer keeps private memory notes about this repository, so what it learns goes into the docs. The app does not change.

## 2026-12-23 — A Linux machine that needs a reboot gets it with the nightly update

- When the operating system asked for a reboot, the server that had just installed an automatic update could be replaced while it was still asking for that reboot. The request was cut off, the machine kept its old kernel, and T3.CodeShip waited about five minutes for a reboot that never came. The outgoing server now waits for the answer first, so the machine reboots, or T3.CodeShip starts at once when the reboot is left for another night.

## 2026-12-23 — Release runbook says which steps wait for GitHub's request quota

- Maintainers can read in the release runbook which steps of a Mac release wait when GitHub refuses requests for its hourly limit, and what continues the release after the others. The app does not change.

## 2026-12-23 — Pull request and issue pages keep your comment and your place

- A comment you have not sent on an issue or a pull request is still there after you open another page, another item, or restart the app.
- After you send a comment, save a title, change a state or refresh, the keyboard stays where you were working. Before, it could jump to the first control on the page.
- In a narrow window, an open issue takes the whole width, as a pull request does. Before, its left edge was cut off.
- On a phone, pull request and issue lists show two lines of a title, and an open pull request shows its whole title.
- With one server, the pull request list no longer shows that server as a filter to clear.
- Small links and marks, such as a pull request's number, its author and the checks mark, are easier to click.

## 2026-12-23 — Scheduled checks keep running while memory is short

- A scheduled task with **Check before running** now runs its check while the machine is short of memory. Before, the whole time was skipped, so a check that repairs the machine, such as the one in Machine health, could not run on the machine that needed it. **Run history** shows what the check found, and the chat still waits until memory frees up. On a Mac that reports critical memory pressure, the check waits too.
- A **One machine** task whose check finds work while memory is short leaves that time to the next machine in its order.

## 2026-12-23 — Settings keep your place when you use the keyboard

- When a button turns off or its row disappears after you press it, the keyboard now stays on the nearest control. Before, it jumped to the first control on the page. This covers moving or forgetting a microphone, adding or removing dictionary words, revoking a client or link, and fitting the map to view.
- "Test microphone" and "Check versions" keep the keyboard while they work.
- On a narrow screen, the buttons above the list of authorized clients and the permission choices for a new pairing link no longer run off the edge.
- Permission names and the filter choices for webhook-triggered tasks now appear in your chosen language on the web. The permission names are also translated in the mobile app.
- Closing a dialog or side panel puts the keyboard back on the control that opened it, unless closing it opened another one, and removing a row inside a dialog moves to the nearest row.
- Refresh and rescan buttons, and saving a ThreadPage or source control token, keep the keyboard while they work.
- Number settings, such as when to settle idle chats, show the allowed range and save only when you finish typing. Before, typing 24 could briefly save 2.
- On a narrow screen, the project and machine choices above Providers, the buttons that add a usage source and the provider names fit in every language.
- Screen readers now announce the provider "Display name" field.

## 2026-12-23 — Pull requests and pushes are found in longer shell commands

- CodeShip now links a pull request, and refreshes linked ones after a push, when the agent runs `gh pr create` or `git push` inside a longer shell command, such as a `bash -lc "…"` wrapper, a multi-line script or a condition.
- A pull request that such a command only looks up, edits or comments on is no longer linked as if the command had created it.

## 2026-12-23 — A chat no longer jumps when it finishes syncing

- The "Syncing messages..." line took a row of its own at the end of a chat, so when it went away, your queued message and its buttons jumped up under the pointer. It now sits in the gap above the message box and nothing around it moves.

## 2026-12-23 — The upgrade test runs after every push again

- Maintainers: the test that updates and crashes a real server mid-turn had not run since the fork's CI was switched off. It now runs on Windows after every push to `main`, and a failed run keeps the server log and the agents' records.
- Its check of a crash right after an interrupt no longer fails at random. It expected the agent to have heard the stop before the crash, which the server never promised. It still checks that the stopped turn does not start again.

## 2026-12-23 — The upgrade test waits for the server's decision about a stopped chat

- Maintainers: after a crash, the upgrade test checks that a stopped turn does not start again. It looked as soon as another chat had finished, so a server that resumed the stopped turn later would have passed. It now waits until the server has decided about that chat, and other tests can use the same wait.

## 2026-12-23 — Usage numbers follow your language's decimal separator

- Percentages and token counts in Usage, Monitoring and Machines now use the same decimal separator as the money beside them. In Ukrainian, Usage reads "59,9%" and "1,38M" instead of "59.9%" and "1.38M".

## 2026-12-23 — A waiting chat wakes for the repository it works in

- A chat that sits in one project but works in another project's checkout could be woken while that other repository was full, only for its first command to be refused. It could also be held back by a red main in the project it merely starts from. Its automatic wakes now wait for the repositories its commands run in, start once there is room, and ignore a red main it adds no work to.

## 2026-12-23 — A refused worktree release names the same file or folder every time

- When several ignored files, folders, links or saved caches in a checkout could not be saved, `release-worktree --save-ignored` named whichever one it had reached first, so a retry could point at a different one. It now names the same one until you deal with it.
- When a file or folder would need a group your account is not in, the message now gives a step you can do: change the group of the T3 home, move the file, or make a new copy of it. It used to tell you to give the file to that group, which macOS refuses. The tests that check these messages also pass on macOS again.

## 2026-12-23 — A slow Windows runner no longer times out the worktree release tests

- Three tests of releasing a finished checkout each ran up to 460 Git commands in a row. On a test machine that was busy with its own updates, one of them passed the two-minute limit and held up an unrelated change. They are now smaller tests that check the same things, so one slow stretch no longer fails them.

## 2026-12-22 — Finished delegated tasks no longer hold worktrees forever

- Results that a waiting `delegate_task` returned before the parent chat recorded them, and that were never marked as received, are now settled at startup. A result the parent's own reply already showed is marked as received; any other result is delivered to the parent chat, a few chats per restart. The finished chats' worktrees can then be released.

## 2026-12-22 — Chats move to another provider by themselves when yours is out of usage

- With **Switch to another account, else resume when the limit resets** on, a chat you started on a named account continues on another provider's account with plan usage left once every account of its own provider is out of usage. Before, only **Auto** chats did, and this one waited for you to press **Continue on**.
- A message you send to such a stopped chat starts on that other account too, instead of failing on the limit first.
- Delegated chats keep the provider they were given, and scheduled runs whose task saves fallback models use only those. Their queued messages now follow the same rule; before, a queued message could move them to any provider.
- **Continue on** still shows when another account could take a chat that will not move by itself: switching is off, or the chat has to keep its provider.
- A chat moves only to an account whose plan CodeShip can confirm for the chat's folder. When it cannot confirm one, the chat waits and its notice says so.
- A chat that names its account never moves onto another provider's prepaid credits, and that now holds for its queued messages as well.
- A message from another chat, a scheduled task or a finished command now waits behind a turn that a usage limit stopped, whichever account the message would use, so that turn is continued first. Before, such a message could start at once on another account, and the stopped turn was never picked up again. A message you type still starts at once, unless it would use the limited account and other messages are already waiting. Then it joins the line, without starting the work ahead of it. A task's next run still replaces its own stopped one.

## 2026-12-22 — An answered approval stays answered while you move around

- After you answer an approval, its buttons stay off when you open another chat, Settings or the chat list and come back. Before, on web, desktop and mobile, they could turn on again until the agent picked up your answer.

## 2026-12-22 — Answered requests say what you decided

- After you answer an approval, the chat shows "Approved" or "Declined" with the request's name, on web, desktop and mobile. Before, it kept the original request text.
- Declining a file change now reads "Couldn't change 1 file", and the summary of the chat's work leaves that file out. Before, both claimed the file had changed.
- Clicking Approve or Decline twice, or both in quick succession, keeps only your first choice, from the chat, Needs you or a parent chat, on web, desktop and mobile. A different second choice now says the request is no longer waiting, and feedback you typed stays in the composer. Before, the second click could show a raw internal error.
- A copied chat marks a declined edit or a stopped command as "(stopped)". Before, it read as if the edit had been made.
- When one answer in Needs you fails late, the next request in that row stays as you left it.
- An approval no longer counts as an extra tool in the summary of a chat's work.
- Your answer stays on record with every provider. Some providers erased it when they closed the request.

## 2026-12-22 — Auto starts your turn on a busy computer

- On a busy computer, a chat on Auto could stop with "The provider could not start this turn" because the check that the chosen account's plan covers it was cut off after 8 seconds. That check now gets a minute, like the account check before it. If it still gets no answer, the turn is tried again instead of failing. Auto still never starts a turn without a confirmed answer.

## 2026-12-22 — A refused Priority 1 launch gets the next free seat or slot

- A launch with `capPriority: "blocker"` that a full machine or a full repository cap refuses now keeps a place in line. It holds the next free machine seat, or the next slot where the repository cap applies, and ordinary work leaves room for it. When there is room, the server wakes the waiting chat to retry. `orchestrator_capabilities` lists waiting launches under `capacity.slotReservations`. A place lapses after a day without room.

## 2026-12-22 — Linking an Azure DevOps work item no longer hangs

- When an agent links an issue to its thread, it now gets an answer within 20 seconds. If the tracker is too busy to answer in time, the agent is told to try again and nothing is linked. Before, links could wait for minutes behind background reads.
- Linking an Azure DevOps work item needs one lookup instead of at least four, and none when the issue is already linked or was just read.

## 2026-12-22 — Exit 0 counts as a passed check only when it comes from the check

- A chat can no longer settle, or claim a verified fix, on a shell command that could have skipped its check or hidden the check's failure, such as `vp test | tail` or `vp test; echo done`. Run the check on its own, or enable `pipefail` before piping its output.

## 2026-12-22 — Idle child chats free up repository slots

- CodeShip can now park an idle delegated task and release its repository slot once every local chat that passed the work down is settled, archived or deleted. Parking keeps the branch and worktree. It waits while a result is still on its way to a settled chat, and tasks delegated from another machine stay exempt.
- An idle subagent or side chat in its parent's worktree no longer holds an extra slot for the same unmerged work. It keeps its slot when the parent is an open plan, review, research, design or brainstorm chat, since those hold none.
- An idle side chat is no longer parked separately from the chat whose worktree it uses.

## 2026-12-22 — Blocked tool calls no longer count as failures

- Monitoring counts tool calls that a permission rule or hook blocked separately from failed ones. Failure reports classify them as metrics, also when a workflow member or a forked skill made the call. The update corrects older entries in this machine's failure ledger when CodeShip had stored why the call was blocked. Older calls of workflow members and forked skills stay as they were. Fleet reports keep the entries they already received. A command that ran and exited nonzero still counts as a failure.

## 2026-12-22 — A slow Windows runner no longer fails the disk space tests

- Before CodeShip creates or restores a checkout, it asks Git where the repository's shared data lives, so that it measures the right drive. It waits one second for the answer. A slow test machine could miss that second, so a test measured the wrong drive, reported a full disk and held up an unrelated change. Tests that run real Git now wait for the answer. The app still waits one second.

## 2026-12-22 — The test server fixture cleans up after itself on Windows

- The fixture that starts a scratch server for mobile runs and for the Windows checks now ends what that server left running before its folder is removed. Before, it stopped only the server, and on Windows a helper process that was still running could keep the folder from being removed.

## 2026-12-22 — A new request in a finished run's chat no longer stops its scheduled task

- A scheduled task skips a time while its earlier runs still work. Work you asked for later, in the
  chat of a run that had completed, counted as such a run, so a long follow-up could hold the task
  back for days. Now only the task's own work counts.
- After a run that failed or stopped, whatever you ask in its chat still counts as the task's run,
  so a new run never starts beside the one you continue.

## 2026-12-22 — A stopped command names another user's process it leaves behind

- When a background command has ended or was stopped and only a process of another user is still running in its group, the result now names that process. Before, a command that ended by itself was reported without a word about it.
- CodeShip no longer waits out the full stop time again each time it checks on such a process.

## 2026-12-22 — Branch status tests no longer wait on the operating system's file watch

- The tests for how a terminal checkout or commit reaches the branch shown in CodeShip now hand the HEAD watch its events themselves. Before, they waited for the operating system to report a real rename of `HEAD`, which a busy Mac can report seconds late or never, so they timed out on loaded machines. CodeShip itself is unchanged.

## 2026-12-22 — An update on one machine no longer stops a shared scheduled task everywhere

- When a scheduled run only waits for its machine, such as for an app update, a repository slot or account usage, another machine can now take the task's next scheduled time. Before, that run counted as working on every machine, so a task set to **One machine** stopped everywhere until the wait ended. Update all linked machines to get this: an older version still counts such a run.
- A scheduled chat that has stalled is now stopped while its machine waits to update. Before, the check for stalled chats waited for the update too, and the stalled chat held the update back.
- A scheduled chat that has been quiet for hours only because its machine holds it, for example for an update or a repository slot, is no longer stopped as stalled. It goes on once the wait ends.
- A scheduled task that is allowed past the repository limit keeps that permission when its chat continues, for example to read the result of delegated work. Before, that later turn could wait in line behind the limit.

## 2026-12-22 — A chat stopped by a usage limit moves to an account that can run it

- A chat that hit its usage limit now moves to another of your accounts when that account's plan is only known per project folder, as with Codex workspace accounts. It used to wait for its reset, sometimes for days, with a free account next to it.
- An Auto chat with messages waiting behind the stopped turn now moves too. Every move was refused while anything was queued.
- Queued messages and background results no longer wait days behind a turn that nothing can continue yet. They start on an account with room, the chat's own included once it can run again, and still wait when the stopped turn itself can go on now or within minutes. With account switching off, they start on the chat's own account once it can run again, after the stopped turn's own resume.
- Switching a limited chat to another account clears its old "resumes at" state, so it no longer shows a wait it left behind. Switching back brings the automatic resume back, unless you had cancelled it.
- The limit notice now says why a chat is waiting: switching is off, the chat is pinned to its provider, every other account is limited too, an account's plan could not be confirmed, or there is no other account.

## 2026-12-22 — The Next turn button stays steady while a reply streams

- While a reply streams and the chat follows it, the **Next turn** button beside the messages stays off, as it does at the bottom of a chat. Before, it switched on and off with every new piece of text on a slow or busy machine, and each switch drew the turn map again. Scrolling up still turns it on at once.

## 2026-12-22 — A failed check counts whatever launches it

- A chat can no longer settle, or claim a verified fix, on an older pass when a newer check failed behind a wrapper or option, such as `env CI=1 vp test`, `bash -c 'vp test'`, `vp run -w check:changed` or `vp.cmd run check:changed`.
- Passing checks that name a folder, package or test slot, such as `vp -C apps/server test`, `vpr test` or `vp run web#test`, now count as proof.

## 2026-12-22 — Park idle delegated children and report their parked ref

- Idle delegated child chats with unmerged commits in their own worktrees now park automatically once their local parent finishes or is idle with the delivered result (and for remote delegates once the launching environment confirmed receipt), freeing their repository slots while keeping their worktrees and branches intact.
- Parking persists the verified private Git ref and commit SHA on the thread and reports them to the parent in `task_status` and `t3_thread_read` until the child is resumed or unsettled.
- Resuming a parked child clears its parked state and reattaches to its checkout (or recreates from the verified parked commit if the checkout folder was removed).

## 2026-12-22 — Idle chats with work that exists on one machine stay in view

- CodeShip now parks an idle chat only when a branch of a remote already holds its latest commit, or your tracker command took the work over. Until now it also parked chats whose commits existed on that one machine, where nobody saw them again.
- Such a chat stays in your active list and keeps its repository slot. Push its branch, under any name, and the next hourly check parks it. CodeShip does not push for you.
- A delegated task and a chat whose worktree folder was removed follow the same rule. If a remote cannot be read, the chat stays open and CodeShip checks again an hour later.

## 2026-12-22 — A stopped chat's retry no longer waits for someone to type

- When a chat stops after too many tool calls, the retry its launcher sends now starts as soon as an app update or a full repository stops holding it. Before, the stop held the retry too, so it stayed queued until someone resumed it. Other messages waiting in that chat stay held.
- When a chat launched by a finished review stops, the stopped chat now asks for attention. Before, nobody was told, because a finished review is never started again.

## 2026-12-22 — Agents can see whether a server admits a rebase review

- `orchestrator_capabilities` now reports `features.postCapRebaseReview`. It is true when the server admits the one rebase review after an approved third round, so an agent can check before it starts a review the server would refuse. A linked machine on an older version does not send it.

## 2026-12-22 — Releases no longer stop when Microsoft's package server refuses a build

- The Linux build steps of a release now drop Microsoft's package server from the build machine's list before they fetch packages. None of them installs anything from it, yet one refusal from it failed the whole release.

## 2026-12-22 — A short memory or network gap no longer costs a scheduled task its day

- A daily or weekly task that comes due while the machine is short of memory now tries again every 5
  minutes until it runs, instead of waiting for its next day. **Once** tasks already did.
- A scheduled run that can't reach its prompt file's remote tries again 15 minutes later. Before,
  a daily task lost that day and a **Once** task never ran.
- A task that waits for memory or disk space keeps its place in line when it then waits for a free
  seat, so newer tasks no longer start ahead of it.
- For **One machine** tasks, another machine can now take over a run whose prompt file could not be
  read. Two machines no longer both start a run that the first one put off and then tried again.

## 2026-12-22 — Sidebar and panel controls work from the keyboard and fit narrow panels

- You can resize the sidebar from the keyboard: focus its edge and press the left or right arrow key.
- The changes panel keeps its layout, wrap and whitespace buttons in reach when it is narrow. Before, at 320 px some of them were cut off. File names there are also cut less short.
- Opening or splitting a terminal with Enter keeps focus in the new terminal. Before, the button's label opened as a dialog and took it.
- Small buttons are easier to hit, among them pin and settle in the sidebar, close on panel tabs, the terminal actions and the approval menu.
- Screen readers now announce what a searchable list is for, such as the project filter and the branch picker.
- File search no longer says "More matches available" when no file matches.
- A side chat nobody renamed shows its name in your interface language, including in its own header, the browser tab, links, confirmations and approval requests.
- On mobile, the chat now tells you why the server refused an answer to an approval. A different second answer now says the request has already been answered.
- A copied chat marks work that is still running or waiting for approval as "(not finished)".

## 2026-12-22 — A slow disk no longer freezes every chat

- The server recorded its own health every five seconds and waited for the disk each time, so a disk that was slow to answer could freeze every chat, for up to 42 seconds on one Windows machine. Health records, connection logs, the tunnel's log, the check that only one server runs, and the count of running landings now wait in the background instead.
- Looking for Codex chats to import, and checking OpenCode Go usage, no longer pause the server while it reads their databases.
- The server no longer waits without end for its health and tunnel logs when it stops on a disk that does not answer.
- The server's log of its own freezes now lists the longest ones too. Many freezes over 20 seconds were missing from it.
- On Windows, landing a change no longer fails when another program, such as a virus scan, holds the landing's lock file for a few seconds.

## 2026-12-22 — Timeline jumps cancel on keyboard and overlay-scrollbar scrolling

- Navigating away with keyboard scroll keys (including when focus moved to the page after clicking the sticky current-prompt header), an overlay scrollbar drag, or a timeline scroll command now cancels an in-flight row jump immediately, so finishing a turn keeps the visible reply in place.
- While the pointer rests on an embedded page, a chat's first message scrolling into place no longer counts its own last scroll as yours, so the timeline keeps following the reply.

## 2026-12-22 — Subagent chats no longer copy their parent's linked issues

- A subagent chat now starts without the issues linked to the chat that started it, so an issue's
  linked chats list only the chats that linked it, and the sidebar loads fewer issue details.
- Updating removes the copied links from existing subagent chats. Issues a subagent linked itself,
  and links on every other chat, stay.

## 2026-12-22 — Two tests no longer fail because the Windows runner is busy

- The test of the blur that hides an account email now holds the blur open while it looks, instead of racing it. The check of an agent-written workflow no longer gives a run ten seconds when a test asks for it: the test's own time limit ends a run that hangs. Both had failed the full Windows suite on `main` with nothing wrong in the app.
- The workflow check now sets up its database the way the server does. It kept its own list of steps before, which had missed two and logged an error on every run. It also no longer lists every step in the test output.

## 2026-12-22 — The Windows check runs a file again when its test process never starts

- When Windows does not start the process for one test file, the check now runs that file once more, as intended since 3 December. The setting that turns this on never reached the tests, so a single slow start failed the whole check and held up new work.
- The check now also records which tests used more than a quarter of their time limit, for the same reason: that setting was lost on the way too.

## 2026-12-21 — Clearer background command failures

- A failed background command now says “Command failed” in the chat timeline and keeps its exit details visible.
- Background commands no longer show a provider and “Not reported” where an agent shows its model.
- On the web, a background command or agent without a label is named by what it was asked to run or do instead of “Subagent”.
- Groups of commands are labeled as commands. Groups that include both commands and agents are labeled as tasks.
- While a chat waits on a running background command, it says “Waiting on a command” instead of “Waiting on a subagent”.
- On mobile, the button and sheet that list a turn's background work say “Commands” or “Tasks” when they hold commands.
- An exported chat lists a background command as “Ran …” instead of “Delegated to a subagent”.

## 2026-12-21 — Background commands catch pipeline failures

- A failing test piped to `tail` now fails the command in Bash, Git Bash, Zsh and versions of `sh` that support pipefail. Results and receipts show the shell and whether pipefail was on. Exit 141 includes a hint about readers such as `head` closing the pipe early. A passing check run this way counts as proof even when its output is piped.
- Retrying a finished command returns its result, and says so when its log has since been removed. Changing the shell requires a new request ID, and a refused reuse names what differs.
- A command's log file exists as soon as the command is recorded, so the path is readable while it waits and when it never starts. Command reports distinguish trimmed logs, unreadable logs and empty output. Working folder errors explain what went wrong, and branch conflicts remind agents to check who owns the branch before deleting it.

## 2026-12-21 — One fix chat per incident

- Monitoring and agents reuse the same fix chat for an incident. Recording an occurrence alone never starts a chat. If delivery is uncertain after a restart, CodeShip keeps the original chat and avoids resending the prompt.
- A fix chat that is still working, or waiting for its own checks or landing to finish, is never replaced.
- After two failed fixes on the same default branch commit, CodeShip pauses new attempts. When the incident identifies an operating system, the fix must run on a matching machine.

## 2026-12-21 — A --save-ignored worktree release refusal names the entry and failed check

- When `t3 thread release-worktree --save-ignored` cannot safely back up an ignored file, it now says which entry stopped it (by its path inside the checkout), what was wrong with it (for example a nested repository, an extra macOS extended attribute, a directory ACL or flag, a special file, the entry limit, a file your account may not link, a full disk, or a file that changed while it was saved), and how to clear it, instead of one generic message. When the fault is in the saved copy, such as an access control list that it inherits from the T3 home, the refusal points there instead of at your file.
- A checkout kept because a check ran out of time now says that the check timed out, not that files changed. The `Retained unpublished worktree backup` warning names the entry that kept the backup.

## 2026-12-21 — Scale machine implementation seats and bound workspace disk reservations

- Default implementation admission now runs in `enforce` mode (gating ordinary writers on machine seats and `main` health instead of the legacy fleet-wide repository cap; set `T3CODE_IMPLEMENTATION_ADMISSION=shadow` to roll back).
- Default per-machine implementation seat limits now derive from 1 seat per CPU core and 1 seat per 2 GiB of total RAM after a 6 GiB reserve, letting higher-core servers and laptops run more concurrent work while live memory admission continues gating RAM pressure.
- Workspace disk install samples are now capped at 4 GiB and hung setup terminals release their workspace disk reservation after 15 minutes so unrelated volume writes or stuck setup shells cannot deadlock new worktrees with `disk_full`.

## 2026-12-21 — Scenario drift guards and separate thread notification toasts

- Upstream sync checks now catch scenario drift against T3.CodeShip's own UI labels (English and Ukrainian) and settings routes, `check:changed` catches UI label removals that scenarios still reference, and the upstream scenarios that had drifted are updated for the fork's UI.
- In-app thread notifications from different threads or environments no longer coalesce into a single toast, so removing one environment closes only its own toasts.

## 2026-12-21 — Ukrainian for labels built by shared helpers

- 57 labels that shared helpers build now show in Ukrainian instead of English. They include idle terminal tab names ("Термінал 2"), side chat and subagent status, attachment and context chip labels, review diff line ranges, project removal prompts, organization policy notices, and thread feedback toasts. The translation check now uses TypeScript's type checker to read text passed to helper parameters and members typed as the translator, including imported interfaces, workspace exports, and callbacks, so this cannot recur unseen.

## 2026-12-21 — Wake-up turns survive a slow account check, a closed session or a usage limit

- An Auto turn whose account check doesn't finish in time now retries by itself instead of failing with "The provider could not start this turn" and losing the run. This happened most to wake-up turns that start when a delegated task or background command ends on a busy machine.
- The same holds when the account check itself fails or runs out of time, for example a Claude CLI that does not answer or an Antigravity health check that cannot finish: Auto moves the turn to another account when it has one, or retries it, instead of failing it for good.
- A turn whose provider session closed, or whose sign-in changed, before the turn could use it now retries on a new session instead of failing. The message never reached the agent, so nothing runs twice.
- When the account an Auto chat runs on has reached its usage limit, a later turn stops as "Usage limit reached" instead of failing as a setup error. It then follows your usage-limit settings like any limited chat: it switches to another account, or resumes when the limit resets if the provider reported when that is.

## 2026-12-21 — Auto compares available allowances from the first request

- Auto prefers accounts with room over accounts with missing readings or nearly depleted limits. It compares separate model allowances on the same login.
- Manual chats no longer push an account to the back of Auto’s rotation. New requests take work already underway into account.
- Starting an Auto chat no longer requires a second search through past provider turns.

## 2026-12-21 — Auto can resume on another account

- When an agent resumes a failed Auto chat, CodeShip honors an account switch and looks for another account with plan allowance from the same provider before deferring the resume.

## 2026-12-21 — check:changed says what changed in Git when it discards the test step

- When `vp run check:changed` discards its test results because Git's environment changed mid-run, it now names the change. An update that replaces git shows as `git, which changed from <old version> to <new version>`, so you know to run again. It also names a change to Git's system config, or to the `~/.config/git/ignore` or `attributes` file when something wrote one. Before, it said only "the Git environment", which left no clue to the cause.

## 2026-12-21 — Awaited Claude tasks wait out long foreground work

- A Claude chat that awaited a background task no longer fails with "Claude did not return a verifiable report for the awaited native tasks" (or "did not finish the root segment") while Claude is still busy with a long foreground command or subagent. Claude Code reports such a call only through heartbeats every 30 seconds, and CodeShip now counts them as progress for the report deadline, so a report queued behind that call, or one that runs a subagent, has time to finish.
- A running command's row now refreshes from those heartbeats too, so it no longer looks stalled while the command runs.

## 2026-12-21 — Faster feedback on invalid command options

- The Auto quota report, Kiro replay recorder, speech catalog sync and evaluation tools for MCP, workflows, pull requests and voice cleanup now report invalid options before loading the runtime. This avoids startup timeouts on busy Windows machines.
- The MCP tool-use comparison finds its default cases file on Windows.

## 2026-12-21 — Keep full-host starts waiting unless failing main checks are enforced

- With `T3CODE_IMPLEMENTATION_ADMISSION=enforce`, a gated implementation start on red `main` now reports failing main checks even when the machine is full or holding its last seat for a waiting drain, instead of reporting only a full host or reserved drain seat.
- In default `shadow` mode, a full host keeps reporting `machine_full` (and any reserved drain seat) without enforcing red `main` checks or probing `main` under the machine lock.
- Scheduled drains, repository-less starts, and local or linked reviewers waking an in-flight change skip probing `main` on a full host while keeping priority for waiting drains.

## 2026-12-21 — Landings renumber a branch's new fork migration again

- The fork migration upgrade test now takes its expected list from the migration registry instead of naming every migration. Two branches that each added a fork migration no longer both edit that test, so a landing can renumber the later one instead of stopping on a rebase conflict. A new test fails if any persistence file other than the registry names the newest fork migration by number.

## 2026-12-21 — Server orchestration lifecycle tests no longer read the live repository checkout

- Fixed `runtimeLayer.test.ts`'s automatic-restart revival test so it no longer uses a nonexistent scheduled task ID or `process.cwd()` as a thread worktree, which previously depended on uncommitted or unmerged branch state and failed on clean `main` checkouts.
- Added a `GitVcsDriver.BeforeGitExecute` hook and guarded both `GitVcsDriver` and `VcsProcess` in `runtimeLayer.test.ts` so invoking Git against the live repository checkout (including during stale scheduled recovery) fails immediately instead of silently depending on host branch state.

## 2026-12-21 — Needs you no longer takes over the thread list

- In a window too narrow for the Details column, and on pages other than a thread, the **Needs you** box no longer sits at the bottom of the thread list, where it took up to 60% of the sidebar. A **Needs you** button beside the thread search shows how many items wait on you and opens the same box over the list: approve, decline, **Later**, settle, **System items**, automation problems, **Finished, not seen** and **While you were away** all work there as before. Your chats keep the whole list.
- In wider windows the box stays at the bottom of the Details column.

## 2026-12-21 — Queued messages after restarts

- The composer guide explains when messages waiting for account capacity resume automatically and when they wait for you to resume an interrupted turn.

## 2026-12-21 — One rebase review after an approved third round

- When review round 3 approved a commit and main moved before it landed, `delegate_task` now starts one review of that commit rebased onto the new main, instead of refusing it as a fourth round. Before, the review the landing rule asks for could not start at all.
- The server checks the rebase in git first. The new base must descend from the approved one. The rebased commit must have no merge commits and must not contain the approved commit. It must change nothing beyond the approved change replayed onto the new main, apart from files that conflicted in the replay. The reviewer must be pinned to the rebased commit in this environment.
- Any other fourth review, a round 3 that did not approve, and a second rebase review are still refused, and the refusal says why. The count survives a server restart.

## 2026-12-21 — Clearer decisions, usage limits and settings

- Approval buttons have their own row on narrow screens. Finished chats keep the last plan and show unfinished steps. New chats keep a link back to waiting work when the decision is out of view.
- Remove individual issue filters without losing the rest of the search. Check the selected change, project, computer or provider before viewing a diff, starting a chat, signing in or scheduling a task.
- Usage distinguishes expired readings from remaining capacity and links signed-out providers to setup. Settings separates provider enablement from sign-in and shows when a different model will start a new chat.
- Preview the same conversation in each theme. Reset confirmations identify the section. Diagnostics groups repeated failures and keeps process controls in a separate menu.
- Release dates and package names have more room on small screens. GitHub links in open-source notices use HTTPS.

## 2026-12-21 — Clearer file requests for restricted reviewers

- The `read_material` tool tells reviewers to omit `side` unless their task names one. This helps them read plans and briefs that have no base or head version.

## 2026-12-21 — Faster EPUB previews and lower chat memory use

- Opening overlapping OpenDocument or EPUB file previews no longer lets them interfere with each other's size limit, and large EPUB chapters render much faster.
- Switching between threads no longer pins replaced thread snapshots in memory through retained chat view handlers.

## 2026-12-21 — Windows worktree setup accepts temporary pnpm workspace state

- Windows worktree setup and release verification now accept `FILE_ATTRIBUTE_TEMPORARY` on installed files such as `node_modules/.pnpm-workspace-state-v1.json` instead of failing the private dependency stage and falling back to a second in-place install.
- Windows worktree inspection refusals now include the entry's relative path and any refused attribute bits in setup and worktree-release messages so future unsupported attributes show up in the first failing log.

## 2026-12-21 — Clearer worktree recovery and safer branch names

- If another worktree is using a missing checkout's branch, CodeShip now explains the conflict and keeps the original error visible.
- Sending a message after an idle period or resuming a held queue in the app retries recovery. Background activity and agent queue resumes respect a previous failure, and an agent resuming the queue keeps the retry your own message or Resume already allowed.
- CodeShip checks other active threads' branches before creating a temporary branch and again before renaming it. If the first check fails, setup stops before checkout. If the second check fails or a custom name conflicts, the worktree keeps its temporary branch.

## 2026-12-21 — Finished chats' worktrees no longer wait forever in the release queue

- A worktree release no longer waits on a durable effect that already failed. A failed effect is final, so only pending and running effects hold a release now.
- A task started with `mode: "wait"` no longer holds its parent's worktree release. The child's run can finish before the parent's task row records the result, and a wait that returned at that moment marked nothing as received. The wait now ends only once the parent's row has the result, so its read marks the result as received. A wait that ends any other way switches its task to normal delivery, even after the parent's run has ended: on a timeout, an interrupted call, or a read that marked nothing. A failed switch is retried, and so is a switch whose delivery failed after it took effect. The result is then delivered without a restart.

## 2026-12-21 — Worktree release accepts pnpm file: dependency links

- Releasing a checkout no longer stops at "unverified hard links" when a pnpm `file:` dependency hard-linked tracked package files into the checkout's own `node_modules`. This includes package files with stricter permissions, a release with `--save-ignored`, and a release requeued with or without it, whose backups keep copies of those links. A tracked file with any other hard link still holds the release, and the refusal names the step that clears it.

## 2026-12-20 — The ACP terminal fallback shows only the input it sends

- A terminal fallback call whose stdin holds a JSON string instead of an object no longer shows input it never sent. `acp-mcp-call` refuses that input, so the tool call now shows without it.

## 2026-12-20 — Antigravity keeps its workflow skill out of your project on every runtime

- T3.CodeShip now turns off Antigravity's `run_workflow` tool in every Antigravity session. This covers the built-in Antigravity provider and Antigravity added through the ACP Registry, including its status and sign-in checks, however the `agy` command is named or wrapped. Before, those registry sessions, and a custom `agy` build whose version T3.CodeShip could not read, still wrote `skills/system/run-workflow/SKILL.md` into the project folder, where it could be committed with your work.

## 2026-12-20 — Auto's usage history no longer stalls the server

- Before choosing an account, Auto reads up to 35 days of usage history. Those reads used the database's single writer and held it for up to a minute at a time, about once a minute, so other work waited behind them. A resumed chat's tool list could time out after 30 seconds. They now run on a background reader, so they never block writes or quick lookups.

## 2026-12-20 — Maintainers: the shared test cache tests no longer fail at random on Windows

- Maintainers: in `scripts/check-changed.test.ts`, the stand-in for another run that writes the shared test cache now waits for readers before it commits, as `check:changed`'s own publish does. Without that wait, its commit could meet the last publish's brief read on Windows and fail the run with "database is locked". The stand-in now reports that wait and the tests require it, so losing it fails them on every platform. A commit that fails, or a stand-in that stops before it commits, fails the test that waits for it instead of the whole run.

## 2026-12-20 — Claude reports when tasks finish together

- A new regression test checks that Claude’s report reaches the chat exactly once when another background task finishes during the reply.

## 2026-12-20 — Show the command label limit before a run

- Agents can see the 120-character label limit when starting a command, so they can shorten a long label before CodeShip rejects the request.

## 2026-12-20 — check:changed passes the React Compiler filter before the test files

- `vp run check:changed` now passes the React Compiler coverage step's test-name filter before the coverage test files instead of last. On a Mac whose endpoint security agent kills a process when its working directory and last argument pass 1 KiB, a change to about a dozen or more client source files used to fail that step at once with exit 137 and no output, which also stopped `land`.

## 2026-12-20 — UI feedback counters are dated, count commands and name every control

- UI feedback's usage counters now keep a count for each day of the last 60 days, so the export shows the last 7 days next to the total. Counts from before this update are kept as one undated span. The export names the device with a random id, so exports from several devices can be added up.
- Each command you run is counted by how you ran it: with its keybinding (a menu bar shortcut included), from the command palette, or from the desktop menu bar. Each choice a command offers, such as a snooze time, adds to that one command once, a command reached through steps in the palette counts once, and a click that a shortcut makes for you is not counted as a click. Every project action counts as one command, so action names stay private.
- The composer's model chip has its own counter, and the model, effort and permission choices in its picker each count separately. Every thread details and composer control now has its own id, so no click lands in an "unlabeled" bucket. Tests fail when a control in the nav rail, thread details or composer of an open or new thread has no id, or when a command runs without being counted.
- With no project open, leaving the command palette's file search with Escape keeps the cursor in the search box, even when you press it right away.

## 2026-12-20 — Check simulated Windows directory listings

- A tool-use evaluation flags a Windows directory listing that omits a declared file before the agent can act on the misleading result.

## 2026-12-20 — Distinguish model stream errors in evaluations

- Tool-use evaluations can read replies with different event spacing and report an interrupted or failed response without printing its payload.

## 2026-12-20 — Distinguish deliberate test failures from broken checks

- An agent reproducing a bug in one Vitest file can declare the exact assertion it expects to fail. CodeShip keeps the real exit code and leaves a confirmed reproduction out of repeated failure warnings.
- A different failure or an unexpected pass still gets your attention. Required checks stay mandatory, and verifying a fix takes a separate passing run.

## 2026-12-20 — Agent instructions pass long text by file or stdin

- ACP agents whose T3 tools are missing now end the terminal fallback call with `-` and feed the tool's JSON arguments on stdin: a quoted heredoc on macOS and Linux, a pipe in PowerShell. `acp-mcp-call` no longer takes the arguments as a command-line argument; it exits with status 2 if it gets them that way, or if stdin is a terminal. On a Mac whose endpoint security agent kills a node process when its working directory and last argument pass 1 KiB, a long delegate brief used to stop the call silently with exit 137. Calls that feed the JSON on stdin show up as T3 tool calls, including Windows calls through `T3_ACP_MCP_CALL`.
- The ship skill and the weekly upstream sync and UI feedback triage tasks now pass comments, item bodies and criteria to the work-item helpers in files.

## 2026-12-20 — See why a chat is waiting

- Queued messages explain what’s holding them up. During a server update, an idle chat no longer shows “Working” or “Thinking”, and “Send now” stays hidden while the update prevents it.
- When a task finishes and the chat is waiting for its result, the chat and sidebar show that work is still pending. On mobile, tap the “Waiting to continue” row to see details.

## 2026-12-20 — Check how agents run long test suites

- The command routing evaluation now lets an agent look up the integration test script before starting it. Only launching the suite through the managed command tool satisfies the check.

## 2026-12-20 — Long answers stay inside the Needs you box

- A long one-tap answer to a thread's question now wraps inside the **Needs you** box instead of running past its edge in a narrow sidebar.
- Approval buttons with long labels wrap the same way, and every answer and approval button in the box is at least 24 pixels tall and wide, so it is easy to hit.

## 2026-12-20 — The Needs you box fits its space again

- In small and laptop-height windows, the **Needs you** box no longer scrolls as a whole or nests scrollbars inside each other. Threads that need you scroll in their own list, and **System items**, automation problems and **Finished, not seen** scroll together in one list below them, so the threads stay in view.
- When a short window leaves too little room for the first waiting thread and the first **System items** action, the box grows past its usual 40% of the column, up to 60%, just enough to show both whole.
- **Open**, **and N more**, **Settle** and answer buttons in the box now match the size of their row's text instead of the page's larger default.
- **While you were away** takes two lines and lists only what finished or recovered. It no longer shows a "need you now" count that disagreed with the **Needs you** count below it.
- The keyboard keys no longer take space in the box or cover it unasked. While you move through the box with the keyboard, a small **? for keys** label on its lower edge offers them (screen readers read it too), and `?` shows or hides the list.

## 2026-12-20 — Needs you orders by urgency class and tracks blocked agent-minutes

- **Needs you** now orders waiting threads by urgency class first — approvals and questions (`blocked`), then failed and usage-limited runs (`failed`), then stalled runs (`stalled`), then guest requests (`review`) — with the longest wait first inside each class, shared across web, desktop, and mobile (including **Next thread that needs you** and the empty composer list).
- The UI feedback Markdown export now records daily agent-minutes blocked on you in **Needs you**, split by reason class, with a 7-day daily average and 7-day trend for the weekly UI feedback triage.

## 2026-12-20 — Auto-park skips unfinished chats and preserves armed usage-limit recovery

- Idle worktree auto-parking only parks `idle` and `completed` chats with no failed rollback, enforced in both the settlement sweep and the auto-settle commit guard, so failed, interrupted, cancelled, queued, and rolled-back chats stay active for recovery.
- Automatic settlement now also leaves failed chats with armed usage-limit auto-resume (`limitRecovery.autoResume`) active instead of settling them and clearing their scheduled resume.

## 2026-12-20 — Pending messages stay visible

- Switch chats or open Settings while a message is sending. When you return, the chat still shows your message and the send button shows whether it’s waiting for confirmation.

## 2026-12-20 — Keep failed checks visible across restarts

- CodeShip now records a failed landing even when the reporting tool is missing or the command stops early. It recovers the report without repeating the push.
- Required checks keep their classification after a folder change or a shell wrapper. The audit uses the original command record, so a software update cannot change which check it expects to find.

## 2026-12-20 — Recover lost proof keys across legacy direct routes and same-port Tailscale Serve

- Direct sign-ins saved before proof-key thumbprints were recorded now detect a lost device key from the token's own `jkt` claim and update sibling encrypted and Tailscale MagicDNS routes when pairing again, even when another saved route returns an expired credential refusal first.
- Hosts using Tailscale Serve on the same port as the server no longer advertise plain HTTP tailnet IP routes that fail against the HTTPS Serve listener.

## 2026-12-20 — Refresh Windows server test timings

- Server test shards balance on fresher Windows timings, taken from the last three successful runs on main.

## 2026-12-20 — Review instructions preserve checkout paths

- Server tests on every platform now catch doubled backslashes in the checkout paths sent to
  reviewers, whether they use a shared checkout or a separate worktree.

## 2026-12-20 — Review rounds tell agents what the next call needs

- A review result before the last round now says the next round is a new `delegate_task` whose task restates the findings, since its reviewer does not see the earlier round. Agents had sent round 2 briefs that only said "the findings are fixed".
- A refused fourth review round now first tells an agent whose change was already re-planned or split to retry in the same turn with `newReviewPart`, and only then quotes the stop rule. Agents had announced the retry and ended the turn without making it.
- The MCP tool-use eval places review rounds with the orchestrator's own rule, reports each review task's round and retry hint as the server does, refuses a fourth round and an invalid `delegate_task` with T3's own checks, and answers a reused `clientRequestId` with the task's current state the way T3 does. Its two review-round cases now pass only when the call they ask for is the one that starts the review, and only for a review T3 would admit from what the eval knows: one in a workflow, another project or an assignment, or after a reviewer finished, earns no credit.

## 2026-12-20 — The server log says how a provider session's close ended after its stop was cancelled

- When a provider session's stop was cancelled while the session was still closing, the close went on but the server log never said whether it finished or failed. It now records either outcome, the same way it does for a close that outlasts its 30-second wait, so a provider process that failed to stop shows up in the log.

## 2026-12-20 — A skipped scheduled run no longer strands unlanded work

- When a newer occurrence of a scheduled task overtakes a failed run, or its task or run window has ended, recovery no longer settles the chat while a repository of the chat or of a delegate under it, in any project or task folder, still holds changed files or commits that are not on the remote default branch. Recovery then offers the run its resume instead, which goes ahead only if the usual resume checks allow it, so it can land that work and release its claim. An agent cannot start the chat's next queued occurrence over that work.

## 2026-12-20 — Web UI gates: shared fixture states and render-count budget

- Added a shared web UI fixture-state module (`apps/web/test/uiFixtureStates.tsx`) covering six canonical workspace states (`idle`, `working`, `failure`, `needs-you`, `notice-overflow`, and `calm`) in both light and dark themes, built on the browser render helper and used by the render scenarios.
- Added a 300-row sidebar single-thread update scenario (`app-sidebar-300-row-update`) to the web render suite so sidebar row isolation regressions are caught before landing.
- Extended `scripts/render-metrics.ts check` (and `vp run check:changed`) to enforce component render-count budgets alongside commit-count budgets against `apps/web/test/render-baseline.json`.

## 2026-12-20 — UI slots ratchet downward and hidden controls stay reachable

- **Command palette reachability:** Added command palette entries (with their shortcuts) for hidden-by-default thread details (`Open in editor`, `Project scripts`, `Web assistants`, `Git actions` including tracked repositories, and `Thread servers`), rail navigation (`Open threads`), and non-resting composer controls (`Choose model`, `Change reasoning effort`, `Change permissions`, `Choose machine`, `Change workspace mode`, `Switch branch`, `Use previous worktree`, `Stash prompt`, and `Start or finish dictation`).
- **Accessible row overflow markers:** Thread hover-card overflow markers now open reliably on keyboard focus with Escape dismissal on web, and appear in the long-press menu on mobile (with a direct action to open overflowed pull requests).
- **UI slot ratcheting:** Locked UI slot caps in `uiSlotLimits.test.ts` to ratchet downward only and added the removal-first rule before UI additions in `docs/internals/10_web-ui.md` and the triage prompt.

## 2026-12-20 — Windows batch launchers keep literal paths

- Provider and editor launchers on Windows now open the intended file when a folder or argument contains text like `%USERNAME%`.

## 2026-12-20 — Windows: a command that never got a host no longer keeps retrying cleanup

- On Windows, when a `t3_command_run` command could not start at all, for example because AppLocker or WDAC blocks CodeShip's process host, CodeShip no longer retries cleanup for that command every second for as long as it runs. This covers commands started after the update. After a restart, CodeShip stops a command host only when the host's own command line shows it was started for that command; another process that merely mentions the command no longer counts.

## 2026-12-20 — Free disk space without losing unfinished branches

- Use the worktree queue in Settings to unload a clean checkout, cancel a pending unload, or resume the saved commit on the same machine.
- CodeShip keeps private files and uncertain work in place and protects unrelated Git registrations during recovery.
- New worktrees and setup jobs check available disk space together. Cleanup reports label size estimates.

## 2026-12-20 — Worktree release accepts Git merge, rebase, and rerere leftovers

- Queued worktree releases no longer stall on an empty `MERGE_RR` file left by commits with `rerere.enabled=true`, a stale `REBASE_HEAD` left by a finished rebase whose commit is on a durable ref, or a `COMMIT_EDITMSG` carrying Git's editor comment template or an earlier durable worktree commit's message. Non-empty `MERGE_RR`, active merge/rebase markers, symlinks, and unpreserved commit messages still hold release.

## 2026-12-20 — A slow worktree setup no longer times out while it is still working

- A delegate whose worktree setup ran a long quiet step, such as checking dependency files on a busy Windows machine, no longer fails after 10 minutes without output. The setup now names each long step and reports it is still working every minute, so the 10-minute limit only catches a setup that stopped making progress. The 30-minute overall limit is unchanged.
- When CodeShip stops waiting for a delegate's worktree setup, it now stops that setup too, instead of leaving it installing dependencies in the background.
- When checking a worktree's installed dependencies runs out of time, setup now says so and leaves them in place, instead of reporting that the installed files changed.

## 2026-12-19 — Commits in two worktrees at once no longer fail on the shared stash

- Contributors can commit in two worktrees at once without the pre-commit hook locking the shared stash or dropping another worktree's backup. The warning about skipping the backup is expected. If a formatter or lint task fails, its edits stay in place for inspection.
- Unstaged edits stay out of the commit when a formatter triggers a three-way restore or another process edits an unrelated file. The hook handles filenames such as `file[1].txt` literally and explains when a filename cannot be read as UTF-8.
- The hook stops if a Git step fails, a task is interrupted, or restoring a tracked file would delete a folder in its way. If the hook cannot put unstaged edits back, it prints the recovery patch path and command. Check which edits are missing before applying the patch.

## 2026-12-19 — ACP wakes count as started only when the agent starts a turn

- On Grok and on ACP agents that report their own work state, a wake now counts as started when the agent itself opens a turn for it, even if the turn fails before its first word. On other ACP agents a wake counts as started once the model writes text or calls a tool. A late tool update that arrives after the agent went idle no longer counts as a started wake. Auto's quota history reads this record.

## 2026-12-19 — Auto Claude turns now pass payer verification when using included API credits

- Fixed an issue where Auto turns routed to a Claude subscription account with active included API credits failed before starting with `"Claude could not verify the payer of its active query."`, because the live query check only recognized OAuth subscription sessions after the adapter switched the process to `ANTHROPIC_API_KEY`.
- The live payer check now verifies included API-credit turns fail-closed against the configured first-party `ANTHROPIC_API_KEY`, the `sdk-ts` entrypoint, settings that do not override them, and an active API-credit grant balance.
- Both this check and the OAuth check now refuse a launch or settings environment that selects another backend, gateway, socket, credential source, settings file, Keychain item or home, and settings Claude could not read cleanly. They also refuse a Claude config folder that Claude and CodeShip could read differently: a lower-case spelling, a relative or untrimmed folder, or one in another Unicode form, and, when no config folder is set, a server home in such a form. The provider's funding status refuses an inherited backend selector even when settings switch it off.
- A refused payer or credit check refuses only that turn: a Claude process that already ran turns keeps its background work for the next checked turn, and a process that never took a prompt is closed.

## 2026-12-19 — Codex keeps the persistent reasoning effort when its model list is briefly unavailable

- A Codex chat or scheduled task that uses `persistent` reasoning, for example on `gpt-6.3-astra`, no longer fails to start with `The model ... does not support "reasoningEffort=persistent"` while Codex cannot list its models for a while. Before, a failed model-list check made CodeShip fall back to a built-in effort list that did not include `persistent`, even though the model offers it.
- The effort picker now shows this effort as "Persistent".
- Failure reports and usage reports now include the `persistent` effort instead of leaving it out.

## 2026-12-19 — A fork branch started from upstream's default branch finds its pull request

- In a fork checkout, where `origin` is your fork and `upstream` is the original repository, a branch you start from `upstream/main` and push to your fork under its own name now shows its pull request, even when upstream has a branch of the same name. Before, CodeShip looked for a pull request from upstream's `main` instead. It also checks again as soon as you push that branch for the first time, instead of after a delay.

## 2026-12-19 — A stopped unmerged-work check leaves no merge files in the checkout

- When a check for unmerged commits timed out or was cancelled while a repository's custom merge driver was running, Git left the driver's `.merge_file_*` inputs in the thread's checkout as stray untracked files. The check now runs that merge in a temporary folder outside the checkout. It reads which files use a merge driver from the `.gitattributes` committed at `HEAD`, which needs Git 2.40 or later; on older Git, or when a driver's command names a path inside the checkout, a branch whose merge needs that driver stays counted as unmerged.

## 2026-12-19 — The snapshot shortcut and command lookups keep time when the system clock jumps

- The desktop snapshot shortcut's double-press guard and the 30-second cache of where commands such as `git` and `codex` were found now measure elapsed time on a clock that only moves forward. Before, if the system clock moved back (a time sync, a manual change, or waking from sleep), the shortcut could ignore presses and a stale command location could be reused until the clock caught up.
- Maintainers: a new lint rule, `t3code/no-wall-clock-duration`, reports an elapsed time, time limit or deadline computed from `Date.now()`, `Clock.currentTimeMillis` or `Clock.currentTimeNanos` outside tests. A per-file baseline holds the existing cases and can only shrink. `node scripts/lint-baseline.ts` now applies each ratchet's ignore patterns, which it previously skipped.

## 2026-12-19 — An environment can move a paired device's sign-in to a new key

- A device paired with an environment can now move its sign-in to a new key, without pairing again, by proving in one request that it holds both its current key and the new one. The sign-in on the old key stops working at once, and the device keeps its name and access in Machines & access. This lets a later update keep the desktop app's key somewhere safer without signing it out of your environments; an environment without this update refuses the move and the device keeps its current sign-in.

## 2026-12-19 — A device that lost its sign-in key asks to pair again

- When a device can no longer prove the key its sign-in to an environment is tied to, T3 Code now says the device needs to pair again instead of retrying the connection forever. If another connected machine has a full-access link to that environment, the device pairs again by itself; otherwise Settings, the chat banner, the sidebar, the Machines page and the mobile app offer Pair again. Pairing again updates every saved address of that machine that lost its sign-in, and leaves the others alone; a plain HTTP address outside your tailnet forgets the lost sign-in and needs pairing over that address to sign in again. A key the device cannot read is reported as a device problem and never asks to pair.

## 2026-12-19 — Every PowerShell script CodeShip writes on Windows reads as UTF-8

- The Visual Studio debugger script now starts with the UTF-8 marker that Windows PowerShell 5.1 needs, as a background command's script already did. Every PowerShell script the server writes now goes through one writer that adds the marker, and a lint check rejects any other way of writing one. A future script that holds a folder name or other text outside English can no longer have it garbled.

## 2026-12-19 — A Mac that sleeps no longer fails Claude and Codex turns as unanswered

- A Claude turn that was waiting on the API when the Mac went to sleep no longer fails on wake with "Claude sent nothing for 10 minutes". The 10-minute limit now counts only time the computer was awake, so a closed lid or Maintenance Sleep is not taken for an API that stopped answering.
- The same applies to the retry budget of Claude and Codex turns: only awake minutes count toward its 10 minutes, so a turn that was retrying a busy or rate-limited API when the Mac slept no longer fails at once on wake.
- A turn the API really leaves unanswered for 10 awake minutes still fails as before, with the same message.

## 2026-12-19 — Working threads in the sidebar stay readable while they rest

- A thread that works in the background still rests quieter than threads that need you, but its row no longer fades. Its title rests in a quieter color that keeps enough contrast to read (WCAG AA, 4.5:1) in Calm and Vivid, light and dark, and its status keeps its own color, so a stalled thread still shows Stalled in its warning color. Before, the whole row faded, which dropped its status and project text to about 2.7:1. Hovering or focusing the row still brings the title to full strength. Rows on the Settled shelf rest in that same color, so they stay readable in every theme, also with an unsent draft, and a working thread's title keeps it while the title is being renamed.

## 2026-12-19 — A provider session that is still closing when the computer sleeps is no longer given up on at wake

- When a provider session stops, T3.CodeShip waits up to 30 seconds for it to close before moving on. That wait now counts only time the computer was awake. A session still closing when a Mac or Windows PC went to sleep is no longer treated as stuck the moment it wakes.
- Server shutdown waits for sessions that are still closing in the same way, including a session whose stop was cancelled while it was closing.
- A close that really takes 30 awake seconds is still logged and left to finish on its own, as before.

## 2026-12-19 — Chats whose change waits in a pull request free their implementation slot

- A chat whose pushed, clean work is the head of a watched, open pull request into the default branch no longer keeps a repository slot or machine seat while it waits to merge, so new work can start. It counts again once it starts a turn, gets new local changes or commits, or its pull request is sent back, fails a check or conflicts. At most the repository's cap of such chats are released; `T3CODE_SUBMITTED_RELEASE_LIMIT` changes that limit.

## 2026-12-19 — `check:changed` keeps passed test groups from a killed run

- `check:changed` now shares the test groups that passed every 15 seconds while its tests run, instead of only after the test step ends. A run that is killed, or whose machine restarts, keeps those groups, and the next run replays them instead of running them again. A change to the test inputs during the run still keeps that run's results out of the shared cache.
- When a publish fails, the summary names it, and later runs rerun those groups. Landing records now count test cache hits and misses and measure the publish time as the `testCachePublish` phase.

## 2026-12-19 — A hung disk holds at most one file system call during Usage scans

- When a disk that holds transcripts stops answering, for example a network mount that went away, Usage scans now start at most one file system call on it, where they used to start one per file or folder until every Node file system thread was stuck. Saved usage, other disks and the rest of the server keep answering. This covers listing and reading transcripts, resolving a transcript folder's real path and disk, and the checks that a folder or an expired file still exists. Antigravity history, which Usage reads on its own path, is not covered yet. When the first file Usage opens on a disk stops answering before it opens, it holds back the rest of that disk the same way: Usage shows that disk's saved usage until the file answers.
- A disk that stops answering in the middle of a scan keeps the calls already started on it. Once Usage gives up on that scan, later scans start at most one more call on the disk until those return.
- If the server starts while a disk is already unresponsive, it does not yet know which folders share that disk, so Usage holds at most two calls on folders whose disk it has not seen answer. Until one of them returns, those folders show their saved usage.
- An expired transcript whose existence check has not answered is no longer counted as deleted: it is checked again once the check returns, and its usage stays in Usage until a check finds the file gone.

## 2026-12-19 — Usage removes the files of saves that never finished

- When the server stopped partway through saving Usage history (a crash, power loss or kill), the unfinished save stayed in the Usage cache folder for good. One save can be tens of megabytes. Usage now removes an unfinished save once it has gone a day without changing. A save that another running server is still writing is never removed.

## 2026-12-19 — Usage forgets old answers when a restart moves provider history

- When a server restarts with a different home folder or a different variable that tells a provider where it keeps its history (such as `CODEX_HOME` or `CLAUDE_CONFIG_DIR`), connected apps now drop the Usage answers they kept from before and ask again. They used to keep showing totals counted from the old folders until a manual refresh. A restart that changes nothing a provider reads still keeps those answers, though apps ask again once after the first restart on this version.

## 2026-12-19 — A hung usage folder no longer holds CodeShip's server open at shutdown

- At shutdown the server saves the transcript usage it has not saved yet. When the disk holding saved usage stopped answering, for example a network folder that dropped, that save waited forever and the server never finished stopping. It now gives up after 10 seconds, logs an error with the folder and how many usage rows were not saved, and finishes stopping. The next start reads again the transcripts those rows came from, if they are still there.

## 2026-12-19 — A stopping server spends its Usage save time only on saving

- The 10 seconds a stopping server gives to saving Usage history no longer go to removing unfinished saves from the Usage cache folder. A running server removes them right after one of its saves instead, so a slow folder cannot cost the history that save would keep.

## 2026-12-19 — Background service updates no longer copy the whole database

- Installed builds now pin the database for a background service update instead of copying it. Before, the pin never started in the installed `t3` executable, so every migrating update copied the whole database without checking free space, and on a large database it failed with `db-backup-failed`. If the database cannot be pinned, for example because another process keeps it busy, the update fails with a `db-pin-*` reason that names the cause, and the server restarts on its current version.

## 2026-12-19 — Windows: a command host that starts late after a restart is stopped

- On Windows, if CodeShip restarted while a `t3_command_run` command was still launching, and the command's host process started after CodeShip had already reported the command as never started, that host could keep running. CodeShip now keeps watching such a launch and stops its job. It stops the job only when the job's member is the host started for that command.

## 2026-12-18 — Background pull request checks no longer make your Azure DevOps actions wait

- CodeShip runs at most two Azure command-line (`az`) processes at once. Its background pull request checks could fill both and queue many more, so creating a pull request, opening an Azure pull request, or refreshing source control discovery in Settings could wait tens of seconds before its own `az` run started. Background checks now use one of the two, and the other stays free for everything else.
- Pull request discovery and the automatic settle sweep now count as background work for every command-line tool they run, as the pull request status sweep already did, so they also leave a forge CLI slot free for what you open.

## 2026-12-18 — Windows tests no longer race the 30-second limit for starting a command

- Tests that run real Git and other commands no longer use the 30-second limit Windows gives a command to start, so a busy Windows runner (for example one installing an antivirus update and taking a shadow copy) can no longer fail them on that limit. Storage cleanup, task folder, rewind and worktree hand-off tests also stop using Git's 30-second default time limit. CodeShip itself keeps both limits.

## 2026-12-18 — A background command always says why it stopped or did not start

- When you archive a chat while one of its background commands (`t3_command_run`) is still running, CodeShip stops the command and records "Stopped: the chat was archived." as the command's result, with whether its cleanup is still pending and its last output. If recording that result fails the first time, CodeShip keeps retrying. Before, one failure left the command marked as cancelled, with no word about the archived chat. This also holds when the chat was archived while CodeShip was not running, and a command you cancelled before archiving the chat still says it was cancelled.
- When a background command could not start, or CodeShip stopped after the command was asked for but before it was recorded, the command's result says why it did not start. If recording that fails, CodeShip keeps retrying, and a retry of the same request starts nothing in the meantime. Before, one failure left the agent waiting on the command.

## 2026-12-18 — Claude custom models get their own Ultracode and Fast mode in every check

- For a Claude custom model, CodeShip now checks the settings Claude Code will actually start with: the model's own Ultracode and Fast mode laid over the instance's launch `--settings`. It previously checked the launch values alone, so it could judge those settings valid, or pick up their environment, when the chat's model said otherwise.
- A restricted review now refuses a custom model with Ultracode on before Claude starts, as it already did for built-in models. A model change made while a restricted review runs waits for its next turn, which checks it first, instead of switching the running review.

## 2026-12-18 — Every MCP tool is checked for what agents see of it

- The checks that keep each MCP tool's parameter descriptions visible to agents, and its unknown arguments refused, now also cover `read_material`, the one tool a restricted reviewer gets. A new toolkit can no longer be added without these checks: a test fails until it is listed with the others. Nothing changes in what agents see today.

## 2026-12-18 — A landing cut off mid-way is settled against main when it runs again

- A landing run again after its lander died, or after its answer was lost, now checks main first, and again while it waits or rebases. When main already holds the change, as the same commit or as a rebased copy, the landing pushes nothing, moves the worktree to main's copy and reports that commit as landed. Before, it ran every check again and pushed nothing new. If main had moved on, it reported someone else's commit as the landed one.
- A remote landing whose lander stopped is followed again on its host, not started a second time. A new landing starts only once the host reports that the run ended without landing and main lacks the change. If neither the host nor main can say, the landing stays `remote-disconnected`, and running it again follows the same run.

## 2026-12-18 — A hung git call costs a landing test one minute, not ten or more

- The landing tests now give each call to main a minute, and stop at origin's first failure instead of trying again for 10 minutes. One git call a test fixture hung used to hold `check:changed`, and every landing waiting on it, for more than 12 minutes. A test fails when a landing test, or a script it runs in a child process, takes the landing functions from anywhere but the test kit. Real landings keep their own limits, and so does the landing command a test starts.

## 2026-12-18 — Faster lint for objects changed inside functions

- Lint rules that read an options object no longer slow down quadratically when a file changes that object inside many functions and passes it to many tests.
- `vp run check:changed` lints every file, not only the changed ones, when a change touches the lint config, the repository's own lint rules or the linter's version, so a new rule cannot land while it flags a file the change never touched.
- Evals that start a Codex app-server stop it within a second of a timeout, even when it ignores the first request to exit.

## 2026-12-18 — Low-priority work on a Mac no longer holds background commands in the queue

- On macOS, a background command an agent runs (`t3_command_run`) no longer waits behind other work that runs at a lower priority (a higher nice value), such as stress tests. macOS counts that work as ordinary CPU use. CodeShip now reads each process's priority and leaves out the CPU time of work that stays at a lower priority than its commands. Work at the same or a higher priority, root processes, processes whose priority or owner changes, and anything it cannot read still hold commands back.
- A command that waited in the queue for memory or CPU now says how long it waited, apart from how long it ran. Its command receipt also records when it was queued.

## 2026-12-18 — Failed native subagents get a failure receipt

- A provider subagent that fails without a failed turn item in its parent chat, such as a member of a Claude workflow stopped by a usage limit, now records a failure receipt, including when its turn item ends without failing. A turn item that arrives later, or a repeat of the same failure with a later time, adds no second count; a retried subagent that fails again counts again. The upgrade adds receipts for such failures from the past week.

## 2026-12-18 — Needs you stays in its box when the chat has no Details column

- In a window too narrow for the Details column, and on pages other than a thread, Needs you is now the same box it is under the chat, at the bottom of the thread list. It takes at most 40% of the sidebar and scrolls inside, so your chats stay in view however many threads wait on you or automation failures pile up.
- "Automation could not fix these problems" moves into that box as well, in place of the folded heading in the thread list from 2026-12-17. Its causes show open; choose the heading to fold them away.

## 2026-12-18 — A landing whose chat ended leaves main's queue

- Maintainers: on macOS and Linux, a local `landing-turn.cjs land` now gives up within seconds once the process that started it has ended, such as the shell of a chat that closed. It leaves the check slot queue, stops its checks and leaves main's landing queue, then ends with `orphaned` without pushing or reporting a failure. Before, it held its place for hours while the landers behind it waited. A landing that already holds the turn still finishes its push, and a remote landing, whose run on the landing host outlives the chat by design, keeps its place.

## 2026-12-18 — Review subagents no longer leave their worktrees behind

- A subagent started on its parent's commit, such as a reviewer, now settles once it hands its result back, and its worktree is removed after its parent settles when "Delete merged worktrees" is on. Before, a parent that amended that commit before landing it left the subagent waiting for unmerged work and its checkout on disk for good. A subagent that committed, changed files or left its branch is still kept.

## 2026-12-18 — The Windows PowerShell installer repairs a damaged install

- Running `irm https://t3.codes/install.ps1 | iex` again now reinstalls a version whose install was left half done (a folder or an empty file where its completion record belongs). Before, the installer stopped with an error and the version stayed broken.
- The installer also works when `T3CODE_HOME` is a relative path and you have changed folders in PowerShell. Before, it could fail at the end, while setting up the `t3` command.

## 2026-12-18 — Real Git tests no longer race Git's 30-second default time limit

- Tests that run real Git through the worktree release and provider start paths no longer use Git's 30-second default time limit, so a busy Windows runner (for example one installing an antivirus update) can no longer fail them on that limit. CodeShip itself keeps the same time limit for Git.

## 2026-12-18 — A refused worktree release saves nothing and says how to fix it

- `t3 thread release-worktree` now checks tracked file metadata before it saves a backup, so a refused release leaves no backup folder behind.
- The refusal names the step that clears it. For a tracked file that pnpm hard-linked into `node_modules` through a `file:` dependency, it names the linked package folder: replace each tracked file there with its own copy, then release with `--save-ignored`. Owner, permission and macOS provenance refusals name their fix too, and **Storage & cleanup** shows the same text for a kept checkout.

## 2026-12-18 — A subagent on another machine survives a restart while it starts

- When CodeShip restarted while a subagent was still starting on a linked machine, the task here failed with "Thread … was not found", and the subagent could still start there with nothing watching it. CodeShip now asks that machine for the subagent again after the restart and follows it to its result.
- A subagent cancelled while it was still starting there is now stopped once it has started, also across a restart.

## 2026-12-18 — A clean worktree no longer counts unchanged binary files as changed

- A worktree whose binary files only had their file times changed, for example when a dependency install linked or unlinked them, no longer shows those files as changed. Before, `t3_worktree_status` could report changed files in a clean worktree, and Settle refused to finish the chat until some other Git command happened to clear it. Only files whose content changed are now listed and counted, in the Changes list, the commit dialog and Settle alike.
- Status checks of such a worktree are faster, since CodeShip no longer reads those binary files a second time.

## 2026-12-18 — A timed-out helper command no longer holds CodeShip past its time limit

- The T3 Connect relay checks which `cloudflared` it has by running `cloudflared version` with a 10-second limit. If that check hung and ignored the request to stop, CodeShip used to wait for it with no end, both at the time limit and when the check was cancelled. It now force-stops the check one second later, and a later check of a working `cloudflared` finds it as before.
- The same holds for the other short commands CodeShip and the desktop app run with a time limit, such as process listings, Windows path lookups, browser and font checks, Keychain reads and cleanup, the Linux primary-paste setting, the main-branch health check, the downloaded Codex check, package-manager update checks, and ACP Registry package lookups and installs: a command that ignores the stop request is force-stopped one second after its limit.

## 2026-12-18 — Windows background commands start one PowerShell, not two

- A background command an agent runs on Windows (`t3_command_run`) now starts directly in the PowerShell that runs it. It no longer waits for a second PowerShell and cmd to start first, so each command begins sooner and uses fewer processes. CodeShip still stops everything the command started, records its exit status and picks it up again after a restart.
- Text outside English, such as arrows, accents or Cyrillic, now stays exact in such a command. This covers what it reads from a program, what it pipes into one, and what its log shows. Windows PowerShell 5.1 used to replace or garble it.

## 2026-12-18 — A Windows folder CodeShip cannot remove names the programs using it

- When Windows refuses to remove a chat's worktree, a scratch folder or a background command's run folder because a program still works in it or has a file open there, the error now names that program and its process id, for example `in use by node.exe (pid 4120)`. Close that program, or end it in Task Manager, and try again. The server log records the same names; it never records their command lines.
- macOS and Linux are unchanged.

## 2026-12-17 — Auto no longer refuses a Claude account because its check ran slowly

- When Auto picked a Claude account, the account check before the turn gave up after 8 seconds. On a busy machine that check often takes longer, so the turn failed with "The provider could not start this turn" even though the account had room. That happened to about one Auto start in seven. Every provider now gets the 60 seconds Codex already had.

## 2026-12-17 — The Auto line above the composer says when Auto chose

- The line above the composer that explains Auto's last choice now says how long ago Auto made it, and keeps that time current. Auto picks a route again for every message, so when the account it chose has since run out of usage or been turned off, the line says so and that the next message will be routed again.
- On the web, the line hides while a model you picked in the composer waits for your next message, since that model replaces Auto.

## 2026-12-17 — Failure receipts show what retention removed

- Each `t3 failure-receipts` page now names its ledger generation, the highest record retention removed and an anchor for the record at the reader's cursor, so incident review can tell lost records from ordinary gaps in numbering and notice a restored backup.

## 2026-12-17 — Messages in long chats send within the confirm window again

- A message in a long chat whose provider session is shared with many other chats no longer times out with "did not confirm the message within 60 seconds". Each send used to spend 15 to 20 seconds reading that chat's provider threads, several times over.
- An Auto command the server has already refused no longer waits behind other Auto sends, or holds them up, each time an automatic resume retries it.

## 2026-12-17 — Every automatic resume passes the same check

- Network and overload recovery, usage-limit recovery, restart continuation and another agent's resume (such as Chat Doctor's) now ask one question before a stopped run continues. A run a person or agent stopped, a chat that is archived, deleted or settled, a run a later chat took over under the same scope key, and a run whose own worktree branch moved after it stopped are no longer resumed by any of them. The refusal and its reason are recorded on the run, a refused usage-limit recovery stops retrying, and a resume still goes ahead when only `main` moved. When the check cannot read the worktree, the resume waits instead of going ahead.

## 2026-12-17 — Reviews can confirm a commit passed its checks

- `node .github/scripts/check-changed-receipt.cjs covers <sha>` tells a review whether `vp run check:changed` passed for that commit against its own base. It exits 0 when it did, 1 when it did not (and names the command to run), and 2 when it cannot tell or the commit is already on main.
- The ship skill and the contributor guides now say to run `vp run check:changed` on the committed head before any review round, so reviews start on commits that can land.

## 2026-12-17 — Automation failures no longer push chats out of the sidebar

- In a window too narrow for the details column, "Automation could not fix these problems" now sits in the thread list as one heading with a count, so your chats stay in view. Open it to see the causes. Wherever it shows, the list scrolls past a set height, and each long error shows two lines until you open it.

## 2026-12-16 — Launched chats keep a full working budget

- A chat that another chat's agent opens (for example a fix chat started with `t3_thread_launch`) now gets the same loop-guard budget as a chat you start yourself, instead of the 200-tool-call limit meant for delegated tasks, so it is no longer stopped halfway through its work. A scheduled task's chat gets the same budget when it wakes again after a background task finishes; only the run the schedule starts keeps the scheduled limit.
- Workflow agent steps now get the delegated budget instead of the 25-tool-call maintenance limit, which stopped them after their first few steps. Only real delegates (subagents, `delegate_task` children and workflow agent steps) keep the delegated limit.
- A message you write in a chat the server created, such as an imported session, now gets the interactive budget instead of the maintenance limit.

## 2026-12-16 — Timed-out commands report after they stop and leave nothing running

- A background command that runs past its time limit is now reported once it has actually stopped, with what it printed while stopping and whether it ended on its own or had to be killed. Before, the report came first and said cleanup was still pending.
- Stopping a command now also ends processes it started outside its process group, such as detached children that ignore the stop signal or that it starts while stopping, when no systemd scope tracks the command, and a stop a CodeShip restart interrupts picks up where it left off. A stop systemd had to finish with a kill is reported as killed after systemd's own wait. A process of the command that runs as another user, which CodeShip may not signal, is named in the result right away, and so is anything else still running; CodeShip keeps trying to stop them.

## 2026-12-16 — Different edits to the same file can proceed

- Antigravity and other ACP agents can try different edits to the same file without being stopped early. CodeShip still stops repeated failures of the same edit, even when the error message changes.

## 2026-12-16 — Failed ACP edits keep their details

- When an ACP v1 agent sends a null update, CodeShip keeps the attempted edit and the error message the agent already reported.

## 2026-12-16 — Antigravity tool access after sign-in

- Antigravity chats can read CodeShip tool files after sign-in. If a tool file is unreadable, the chat now explains the problem before sending your prompt.

## 2026-12-16 — Clearer reports when a delegated run stops

- When a loop guard stops a delegated run, the parent now sees the last three eligible ACP and Codex calls. The report marks unconfirmed changes as unknown and tells the parent to check the workspace before continuing.

## 2026-12-16 — GitHub pull requests stay in your fork by default

- Adding an `upstream` remote no longer sends a pull request to the parent repository. CodeShip uses `origin` unless you select another remote with `gh repo set-default`. The server's `GH_REPO` environment variable no longer overrides your checkout's selection.

## 2026-12-16 — Interrupted reviews flag missing verdicts

- When a server restart interrupts a review, the parent agent sees why the verdict could not count and how to retry the same commit with a fresh reviewer.

## 2026-12-16 — More reliable landing recovery tests

- Landing tests now simulate a lost reply only when Git accepts the lease update. Rejected pushes keep their error messages, and other clones stay connected.

## 2026-12-16 — A stalled landing no longer holds main's landing turn

- A landing that makes no progress for 30 minutes while it holds main's landing turn now gives the turn back, and the next landing in the queue takes it. Checks are exempt, since the turn's three-hour end already limits them. Before, one landing waited on a git call that never finished and held main for 2 hours 20 minutes, so nothing landed in that time.
- The lease now shows which step its landing is in and when that step started, so a stuck landing is visible from the lease alone.
- A landing's git calls no longer start git's automatic maintenance. Stopping a landing could freeze that maintenance forever, and the frozen process kept the landing waiting and held the repository's maintenance lock.
- A landing's command no longer waits for its output to close once the command and everything it started have ended.

## 2026-12-16 — More reliable Windows checks for linked replies

- The Windows test for a dropped reply receipt now checks that a linked machine retries the confirmation once, even when the first request overlaps a scheduled retry.

## 2026-12-16 — Reliable checks for linked replies

- The test for a dropped reply receipt now gives a slow linked machine time to identify itself before the retry. This fixes an intermittent failure on Windows.

## 2026-12-16 — Package backups on macOS

- CodeShip can now back up package files at the hard-link limit when macOS gives the original and copy matching provenance. A mismatch still keeps the checkout intact.

## 2026-12-16 — Mobile app stays idle outside a new task

- The mobile app no longer wakes every minute to refresh the new-task model choice while no new-task draft is open; sending a task starts the model the composer shows.

## 2026-12-16 — Maintenance: the ref snapshot eviction test no longer times out on a busy machine

- For people who work on T3.CodeShip: the test that proves one repository's outdated branch lists never push another repository's out of the cache ran 70 rounds of real Git, about 50 seconds on a quiet Mac, and passed its two-minute limit when landing checks shared the machine. It now gives the Git driver room for two cached branch lists, so about 25 Git starts reach the same eviction instead of about 560. It takes a quarter of a second on a quiet machine and about one second with four copies running beside a full CPU load. A new control test fails if the driver ignores that smaller room, and the main test now also checks that the busy repository's new branch appears once its list is refreshed.

## 2026-12-16 — Tool discovery in resumed chats

- Resumed agents can load their saved tool list while CodeShip is writing other changes to the database.

## 2026-12-16 — Unused macOS release run reader removed

- Removed `.github/scripts/release-macos-run.cjs`, which reported the macOS build a Release (fork) run started. Its only caller was the weekly dependency upgrade task, which has been retired. Releases themselves are unchanged.

## 2026-12-16 — Testing scheduled HTTP requests

- The testing guide explains how to advance a simulated clock without timing out a real request and links to a working example.

## 2026-12-16 — Scheduled reviews get the next available seat

- When a scheduled review marked as a drain has to wait, new implementation work leaves it the next free seat on that machine. Memory and live-run limits still apply.
- Automatic implementation starts now respect the machine's seat limit in the default shadow mode, including in projects without a Git repository. Hosts with fewer than two CPU cores or less than 8 GiB of RAM default to zero seats. Set `T3CODE_MACHINE_IMPLEMENTATION_SLOTS` on the server and restart it to change the limit.
- Run history shows when a check found no work, even on a full machine. It also distinguishes a full machine, a reserved seat and failing checks on main from a repository at its concurrency limit.

## 2026-12-16 — Scheduled work and archived chats

- Scheduled tasks show when a chat failed after it started. The work timestamp requires a completion report and a matching completed run. Missing evidence shows as unknown.
- Reports and stall handling in a reused chat apply to the run that started the work. The task list refreshes when the run finishes.
- Agents can page through archived chats and filter them by status, project and snooze state.

## 2026-12-16 — Balance server tests by platform

- Server test shards and cached test groups now use the same platform timings. Refreshing timings leaves cached results reusable.
- Windows checks flag individual tests that exceed a quarter of their timeout, including tests in new files.

## 2026-12-16 — Usage keeps less history in memory

- The server compresses saved **Usage** history once no Usage request has read it for 10 to 20 minutes. On one real history, that cut the memory it held from 21 MB to 6.4 MB. A date range ending today decompresses only the transcripts it reaches, and totals do not change.

## 2026-12-16 — Usage no longer re-imports an older cache it already saved

- When CodeShip stopped after saving usage from an older build's cache but before removing that cache, every later start read the whole cache again and rewrote all saved usage. A start now removes it unread. A cache an older build writes later is still imported in full.

## 2026-12-16 — Make the worker deadline test deterministic

- The server test now waits for the simulated Windows host to start before advancing its clock. Slow filesystem checks can no longer expire the test before the host starts.

## 2026-12-16 — Check disk space before creating a worktree

- CodeShip checks the repository and worktree drives before creating a branch. If either has less than 1 GiB free, it reports how much space remains. If the drive fills during checkout, CodeShip explains the Git error without exposing file names.

## 2026-12-16 — Keep stricter file permissions across worktree release

- On Linux and macOS, `t3 thread release-worktree` can preserve stricter permissions on tracked files. CodeShip checks that it can restore them before removing the checkout and reports unsupported metadata when you request release.

## 2026-12-16 — Windows worktree setup frees temporary disk space

- When Windows worktree setup falls back to installing dependencies in place, it removes the temporary copy even if the install fails. A retry also cleans up copies left by earlier completed runs.

## 2026-12-15 — Antigravity resumes after a lost connection

- With **Retry threads after network errors** on, Antigravity threads that stop because of a DNS lookup failure or a socket timeout can resume automatically when the connection returns.

## 2026-12-15 — Auto no longer picks Antigravity's orchestrator models

- Auto skips Gemini Pro Orchestrator and Antigravity's other orchestrator models. Each runs several agents for every turn, so deep-tier tasks that Auto sent to one used many times a single model's quota and could stop at the tool-call limit with nothing done. Deep-tier work on Antigravity now runs on a single-agent model: Gemini Argon where your account lists it, else Gemini Neon. When work runs out of usage and Auto picks another model for it, that model is never an orchestrator either, even when an account's default model is one or an orchestrator has the same name as the model Auto chose. You can still pick an orchestrator model yourself.

## 2026-12-15 — Codex chats no longer stall for two minutes when Codex restarts

- When T3.CodeShip restarts the shared Codex app server while a chat or delegate is starting, the start now fails at once and is retried on the new server, instead of hanging for two minutes and failing.

## 2026-12-15 — Cleanup recognizes delivered delegate results

- CodeShip can release a finished checkout when the parent received the full result in a notification that named the child thread. A notification that only points to the result still needs a separate record that the parent read it.
- Closing a verified unused side chat no longer blocks release of its shared checkout after cleanup finishes. Chats that had work or lack this evidence still keep the checkout.
- The Windows suite now checks that related chats can release and reopen a shared checkout without losing local work.

## 2026-12-15 — Chats report when a guard stops their work

- When a guard stops a launched or delegated chat, the chat that started it gets the reason and a short, redacted record of recent calls. Only one automatic retry can start within 30 minutes. Stopping a chat yourself sends no recovery wake.

## 2026-12-15 — Release checkouts after idle dependency cleanup

- CodeShip can release a finished checkout after idle cleanup removes all its
  dependency folders, including after a commit or a build. A partial install,
  changed setup marker or unverified cache backup keeps the checkout.

## 2026-12-15 — Cleanup handles late delegate wakes and closed side chats

- Cleanup also counts a delegate result as delivered when the parent got it in an older notification that carried several results, or when the result arrived while its notification waited to start. A notification sent before the child's latest result does not count.
- A deleted chat refuses new messages, and a side chat that did any work before it was closed keeps its shared checkout. A steered message that missed its turn ends quietly once its chat is deleted, with no error or retry.

## 2026-12-15 — Clearer result when linking both ways loses the answer

- When you link a machine both ways and its answer is lost after it may have linked back, you are told the link back could not be confirmed, instead of being told it was not made. Check that machine's Linked environments before linking again.

## 2026-12-15 — Release completed checkouts across linked machines

- A remote delegate can hand back a clean checkout after the launching machine confirms it saved the full reply. The launching machine retries interrupted confirmations, including after a restart.
- The release command explains this check. Thread status shows whether the peer confirmed the latest completed run, so you can check without sending a new message.

## 2026-12-15 — Safer retries on linked machines

- If a linked machine stops answering, agents can retry a terminal command or a scheduled task with the same request ID without typing the command or starting the task twice.

## 2026-12-15 — Long requests to linked machines over T3 Connect

- Cloning a project, fetching a scheduled task's prompt or preparing pull request guides on a linked machine over T3 Connect no longer fails after about 100 seconds. Both machines need this version.

## 2026-12-15 — Landing tests that lose a push's answer no longer hang on some commit ids

- Maintainers: The test helper that drops one answer from origin found the end of origin's list of refs by looking for the text 0000. A commit id that held those digits ended the list early, so every push through the helper hung until its time limit, and a landing test failed after about 12 minutes once in a few hundred runs. The helper now reads the list packet by packet, and a test pushes through it while origin lists such a commit.

## 2026-12-15 — Mac release retries reuse the prepared bundle

- When GitHub cannot assign a Mac to a release build, CodeShip can try another Mac image without copying the release bundle again.

## 2026-12-15 — Fewer delays for Mac updates

- Mac releases can now build and test the signed app on the same Apple silicon runner, avoiding a second wait when GitHub is short of Macs.

## 2026-12-15 — Better runner selection for Mac releases

- When a Mac build succeeds but verification cannot get a runner, the next automatic selection accounts for that later failure.

## 2026-12-15 — Auto runs that start while the machine is offline wait for the network

- When Auto cannot check the chosen account because the machine has no network, for example during a power cut that takes the router down, the run no longer fails as "The provider could not start this turn" after trying every other account. It says the network is unreachable and starts again by itself once the network is back, when "Retry threads after network errors" is on. Each account check that gets no answer now writes its reason to the server log.

## 2026-12-15 — The cause of refused fetches in partial-clone landings is known and tested

- Maintainers: Git before 2.98 can treat a file version it merged earlier in the same rebase as missing. It then asks origin for that version together with the ones it really lacks, origin refuses the whole fetch, and the landing fails. The fetch before each rebase, added on 2026-11-29, keeps such a request off origin, because Git finds everything it names locally. A new test reproduces the refusal against a real origin with lazy fetching on, and the code now states the cause.

## 2026-12-15 — Clearer controls in narrow chats

- The composer keeps the model, access level and checkout visible when space gets tight. Chat titles and Usage filters have more room on small screens.
- Thread details show the pending decision and model on separate lines. The test and review actions say when they ask the agent to fix code, and ending a terminal session has a distinct label.

## 2026-12-15 — The ship skill says what to do when a landing finds the drive full

- Maintainers: the ship skill now covers the `low-disk` landing result. Free space, then run `land` again directly or come back later through a scheduled task, rather than wrapping it in a waiting script, which hides the landing from CodeShip and keeps the chat from settling. No change to the app.

## 2026-12-15 — Clearer Claude account totals and better use of weekly allowances

- **Usage → Limits** groups likely duplicate Claude weekly reports across machines. Choose **Show all reports** to check them separately.
- Auto and account switching favor usable subscription quota in the last 24 hours before its weekly reset. Session limits, provider holds and API credit limits still apply.

## 2026-12-15 — Worktree backups at the hard-link limit

- CodeShip can preserve package files that have run out of hard links. It keeps an independent copy and checks it again before releasing the checkout.

## 2026-12-15 — Maintenance: worktree release tests no longer hang on a slow machine

- For people who work on T3.CodeShip: the tests that hold a new checkout's background index refresh used to hang for two minutes when Git's first refresh was slow, as on a busy Windows runner, or when the refresh failed before its copy. They now always reach that background refresh, and when a refresh ends early the test fails at once and names the step it never reached.

## 2026-12-14 — Maintenance: tests for what an earlier Antigravity turn leaves behind

- For people who work on T3.CodeShip: tests now check that a scheduled wake-up an earlier turn left, with a duration no real timer has, does not keep the next turn open, and that a subagent an earlier turn started keeps the next turn open until it reports back.

## 2026-12-14 — Antigravity turns end when the agent is really done

- A turn that ends on a temporary Antigravity outage (a broken stream, or a 502, 503 or 504 error) now continues by itself instead of failing.
- A usage limit stated as a wait now counts from when the error happened, so the reset time is correct even if CodeShip reads the error later.
- A turn stays open while a subagent works on a follow-up message, and while a scheduled wake-up is pending, even one this version cannot fully read. It still ends once the agent is done.
- A background command the agent started, such as a dev server, no longer keeps the turn open.
- A subagent that has been silent for ten minutes (thirty while a tool it started, such as a command or a scheduled wake-up, still runs), or was stopped, no longer keeps the turn open, even in a conversation that has started many subagents.
- Unfinished steps left by an earlier cancelled turn no longer stop CodeShip from noticing that the next turn is done.

## 2026-12-14 — Less disk activity when checking Antigravity limits

- CodeShip cleans up temporary files after each check, even when it times out, and skips rewriting unchanged sign-in files.
- Automatic checks wait longer after repeated failures. Choose **Refresh limits** to retry right away.

## 2026-12-14 — Auto runs the model nearest the tier a task asks for

- Auto now sends standard-tier work to Claude Sonnet and fast-tier work to Claude Haiku. Before, a standard-tier task on a Claude account ran on Opus at extra-high effort and used up the plan faster. Deep and frontier work still gets Opus.
- When a provider has no model in the requested tier, Auto picks the nearest tier it does have, preferring the stronger one when two are equally near, and never one below the task's minimum.
- An Auto thread keeps the tier its task asked for when a usage limit moves it to another provider, when its queued message starts on another account, and when Auto routes a later message again.

## 2026-12-14 — Codex retries a ChatGPT model list that did not load

- A Codex turn on a shared ChatGPT account no longer fails at once with "Could not load your ChatGPT models. Check your connection and retry." when the connection drops, the request times out, or ChatGPT is busy or rate limiting. The turn retries like other session-open failures that pass. An Auto turn still moves to another provider first, and now retries Codex when no other provider is available.
- A model list ChatGPT refuses for another reason, or one this version cannot read, still stops the turn. Server traces now record what ChatGPT answered.

## 2026-12-14 — Delegated tasks wait for memory

- A task an agent delegates while the machine is short of memory now waits its turn and starts by itself once memory frees up, instead of being refused. `task_status` reports it as queued with the reason, the child chat says **Waiting for memory**, it keeps its place through a restart, and **Stop** or `task_cancel` takes it out of the line. A task another machine delegates here is still refused, so that machine can run it elsewhere.

## 2026-12-14 — Commits catch long lines in the development guide

- Maintainers: a commit that stages Markdown now fails when a line of the development guide runs over its 240-character limit, instead of the landing failing on it later.

## 2026-12-14 — The commit line check reads only a staged development guide

- Maintainers: a commit no longer fails on a long line left unstaged in the development guide. The line check reads the guide only when the commit stages it, after formatting.

## 2026-12-14 — Fleet pauses no longer turn scheduled tasks off

- A fleet pause now holds a machine's scheduler instead of switching its tasks off, so resuming leaves every task as it was, including tasks that ran during the pause and tasks shared with machines the pause left running.
- After a resume, due work runs under the usual missed-run rules. A one-time task whose time passed during the pause runs too.
- The scheduled tasks page shows which machines a pause holds. **Run now** is refused on a paused machine until the pause is resumed.
- If a pause from an older version switched tasks off, they come back on when that pause is resumed.

## 2026-12-14 — Landings wait out another checkout's packed-refs lock

- `node .github/scripts/landing-turn.cjs land` no longer fails with "Unable to create '.git/packed-refs.lock': File exists" when a git command in another worktree holds that lock while the landing deletes one of its temporary refs. Git now waits up to 30 seconds for the lock instead of one.
- If the lock is still held after that, the landing goes on and prints the temporary ref it could not delete, with the `git -C <worktree> update-ref -d` command that removes it. A worktree that still has that ref cannot be handed off until the ref is removed.
- Under the same lock, git exits successfully but leaves `REBASE_HEAD`, `CHERRY_PICK_HEAD` or `AUTO_MERGE` behind, which also kept the worktree from being handed off. The landing now deletes them, waiting for the lock in the same way, after its rebase onto main, after undoing that rebase, and after moving the worktree to a commit landed on another machine.

## 2026-12-14 — Linked-environment reviews record their verdict

- A review delegated to a linked environment with `worktreeCommit` now gets the same review-record note and verdict request as a local one, and `t3_review_records` lists its verdict for that commit, naming the reviewer's thread and environment.
- A verdict there counts only from the reviewer's first turn, as it does here: a report without a submission, or a submission after the run ended, records `unstated`, and a thread there that got another message or turn, or whose instruction was edited while it waited, records nothing.
- The reviewer's turns in the linked environment start only on a checkout at the reviewed commit, as a local pinned review's do.
- A linked environment running a T3.CodeShip version that cannot report the reviewer's turn refuses such a review before it starts, and asks to be updated.

## 2026-12-14 — Long T3 tool calls no longer stop Antigravity turns as stalled

- An Antigravity turn that waits on a long T3 tool call, such as `request_secret`, a first `preview_open`, `t3_project_clone` or `html_render`, or on a question to you, is no longer stopped as stalled after 10 minutes. The turn's stall and inactivity timers start again when the call ends.
- When a call's request is aborted or the agent's process is replaced, the call stops holding the turn at once. A call that never ends stops holding the turn after the longest time that tool can wait.

## 2026-12-14 — Agents learn where a misplaced tool argument belongs

- T3 tools now refuse an unknown key inside an argument sent as JSON text, such as `delegate_task`'s `target` or `schedule_task`'s `schedule`, as they already did for the same argument sent as an object. Before, the key was dropped and the call ran without it.
- A refused argument now comes with a hint: where its key belongs (`"model" belongs inside "target".`), or the close name the agent likely meant (`Did you mean "target.model" instead of "target.modl"?`). When unknown keys sit in different objects, the message lists the keys each object accepts.
- A call to a linked environment refuses a nested argument that machine's version does not take, even when the caller marked it as safe to leave out. Only a whole top-level argument is left out.
- `delegate_task` describes a workflow participant's `targets`, `differentDriverFrom` and target `environmentId` in its schema, so agents see those rules.

## 2026-12-14 — Scheduled runs skipped for memory

- When memory has refused every scheduled run on a machine for an hour, **Needs you** now says so under **System items**, with the process that holds the most memory and its size, on web, desktop and mobile. It clears once a scheduled run starts there. Agents see the same notice in `list_scheduled_tasks`, and the server logs one warning per streak.

## 2026-12-14 — System items in narrow windows

- **System items** (expired sign-ins, MCP sign-ins, usage holds, Manual steps and machines short of memory) now appear at the top of the thread list when the chat is too narrow for the Details column and on pages other than a thread, as waiting threads already did. Before, they showed only in the docked **Needs you** box.

## 2026-12-14 — The commit hook's context budget check tests what is being committed

- Maintainers: a commit that changes the agent-context budget's text, its recorded values or its test now runs `AgentContextBudget.test.ts`, and the hook refuses the commit and names the files when any of them has edits left unstaged. The test reads the working tree, so before this it could pass on edits the commit did not hold, and the landing failed minutes later.
- The hook's tests run the real hook through `git commit` on Windows too.

## 2026-12-14 — Landings renumber the fork's own migrations

- Maintainers: when two branches add the same CodeShip migration number, the later landing renumbers its migration after main's and goes on, as it already did for upstream migrations. It also updates the paths to the moved migration and the test stop points the branch added for it; when one still names the old number, the landing stops instead.

## 2026-12-14 — Long resumes no longer fail the turn

- On a busy machine, reloading a long chat's history could take longer than the idle timeout. CodeShip then closed the provider session, and the turn failed with "The provider could not start this turn." CodeShip now keeps the session open until the reload finishes.

## 2026-12-14 — Scheduled checks keep running while accounts are out of usage

- A scheduled task with **Check before running** now runs its check even when every account it could use is out of usage, since the check needs no model. **Run history** shows what the check found, and the run is skipped for usage only when the check finds work. Check-only tasks, such as a canary that records each run, no longer leave hours without a record while a machine is limited.
- A **One machine** task whose machine claimed a time and then skipped it for memory or usage after the check leaves that time to the next machine in its order.

## 2026-12-14 — Fast tool calls run one after another no longer trip the loop guard

- When Antigravity or Codex runs a step's tool calls one after another and they fail within milliseconds, the calls still count as one attempt, so the loop guard no longer stops a healthy run before the model sees a single result. Three real retry steps that hit the same error still stop it, whether or not the model writes anything between them.

## 2026-12-14 — Servers report the commit they run

- `t3_environment_read` and the server's `server-runtime.json` now show the `main` commit a server was built from (`serverCommitSha`), whether the build has changes beyond it (`buildDirty`), and its `gitVersion`, so you can tell whether a machine already runs a fix.

## 2026-12-14 — Automatic settlement keeps chats with unlanded work in other repositories

- A chat that committed to or pushed a branch in another repository stays active, and is not parked, until that branch's work reaches the repository's default branch, a pull request ends at its latest commit, or you delete the branch. Before, only the chat's own worktree was checked.

## 2026-12-14 — The ship skill confirms a queued worktree release with `release-queue`

- The ship skill's release step now has agents confirm a queued worktree release with `t3 thread release-queue --json`. It used to send them to look for a request file, but the server keeps release requests in its database.

## 2026-12-14 — Link IPv4-only machines over Tailscale

- Linked environments can use a machine's MagicDNS name in both directions, even when Tailscale Serve is off and the server listens only on IPv4.

## 2026-12-14 — Upstream sync tests pass on a loaded machine

- Maintainers: the upstream sync tests start fewer processes, and the slowest of them takes about half as long, so they no longer time out on a busy machine and fail landings that have nothing to do with them. A sync run that renews its own lease no longer fetches that lease back from origin first.

## 2026-12-14 — A landing on a Windows PC no longer counts sleep as failure time

- A landing started on a Windows PC that then sleeps keeps waiting when the PC wakes, even if the network is not back yet. Before, the hours asleep counted toward the ten minutes after which a lander gives up on an unreachable origin, as they once did on a Mac.
- A landing waiting in the queue through a night asleep, on a Mac or a Windows PC, keeps waiting when the machine wakes. Before, sleeping past the three hours a wait may see nothing move ended it at the first look after waking.
- Time limits on a landing's fetches and pushes, and the wait before it takes over an abandoned lease, also leave out a Windows PC's sleep.
- `check:changed` gives test groups that failed while a Windows PC slept their one retry, as it already did on a Mac. A time sync that moves the computer's clock no longer looks like a sleep.

## 2026-12-14 — Windows stall diagnostics guard catches more broken wirings

- For people who work on T3.CodeShip: the workflow test that keeps the Windows stall sampler and diagnostics in every Windows test job of the changed-files and full-suite workflows now also fails when anything else in the job names the stall report script (a step running it early would stop sampling before the tests) and when a matrix axis multiplies a job under one name. Outside the step that starts the sampler, a job's expressions may read only named `github` properties other than the token, and no secrets, so forms that carry the whole context, such as `toJSON(github)`, fail it too.

## 2026-12-14 — Windows stalled process starts

- Fixed Git and other commands on Windows being reported as timed out when Windows was slow to start them but the start then succeeded. This also covers commands that were waiting in line behind a stalled start. If a start stays stuck for more than a minute after the command's time limit, the command is still reported as timed out. Each start that takes longer than a second is now logged with how long it took.

## 2026-12-14 — Full Windows suite jobs report the runner's early stall window

- For people who work on T3.CodeShip: the full Windows suite that runs after each push to `main` (eight server shards, Web and Other packages) now samples the runner's busiest processes, disk and clock gaps from right after checkout, as the changed-files Windows check already did. At the end of every job, whether its tests passed or failed, it prints the samples from job minutes 3 to 10, where the recurring stall falls, with the boot time, Defender status and scheduled tasks. A stall later in the job is sampled but not yet printed. The diagnostics never change a job's result, and a workflow test fails when a Windows job of either workflow loses them.

## 2026-12-14 — Workflow participants keep review rules and no longer wait on skipped peers

- A `delegate_task` whose workflow participant declares `role: "review"` is now a review even when the call leaves `role` out. It counts toward the three review rounds, cannot be started by a reviewer, and is pinned and recorded like any other review.
- A workflow participant delegated without a target from an Auto parent that has already settled on a model now uses Auto routing, so the participant's own targets decide its provider.
- A participant whose `differentDriverFrom` names a `maySkip` participant, or one whose task failed, was cancelled or was interrupted, no longer waits forever for it. Whichever of the two takes its seat later still has to use a different provider: Auto leaves the other's provider out and says why when nothing else fits, and a target that names that provider, or a linked environment that offers it, is refused as `Workflow refusal [independence]`.

## 2026-12-14 — Workflow refusals say why

- A `delegate_task` that a workflow refuses now names the reason in its message, such as `Workflow refusal [participant_taken]` or `Workflow refusal [target_mismatch]`. When the participant is unknown, its role differs, or it is already taken, the message also lists the declared participants and the tasks that already hold the workflow's participants. A target mismatch names each target the chosen provider, model or options fail.
- Unknown, already taken and wrong-role participants are refused before the task's worktree, review checkout or Auto route is prepared, and before a linked environment is contacted. These refusals now use the `invalid_request` code.
- A task delegated to a named model in another environment no longer reports only "Unable to record the delegated task." when its workflow refuses it: the message now includes the reason.
- Auto no longer says it has "no eligible provider with verified funding" when the real problem is a workflow refusal, such as a participant that is already taken, unknown, or belongs to a declaration that has finished. It reports the workflow refusal instead.
- MCP tool analytics record arguments that fail a tool's schema as `invalid_params`, not as a handler exception.

## 2026-12-14 — Worktrees start on a slow network

- A new worktree based on `origin/HEAD` no longer fails when the remote takes too long to say which branch is its default. Worktree setup now uses the default branch your last fetch recorded, as it already did when fetching that branch takes too long. Each time it does, the server log gets a warning naming the remote and the local ref it used. Without such a local record, setup still fails with the timeout message.

## 2026-12-14 — Worktree release accepts finished nested native subagents

- `t3 thread release-worktree` and storage cleanup no longer refuse a checkout with "A thread sharing this checkout has no run to release." when it was shared with a finished native subagent started inside another native subagent, such as a Workflow critic in a brainstorm. Such a subagent releases under its parent's run once it and every native subagent above it have finished.
- A nested subagent that is still running, or whose parent has a run of its own the subagent did not record, still holds the checkout.

## 2026-12-14 — New worktree threads no longer fail setup while their branch is renamed

- A new worktree thread no longer fails with "Workspace preparation failed during run setup script: Setup script exited with 1." when its setup script ran Git while the thread's generated branch name was being applied. The setup script now starts once the branch has its final name.
- Branch naming still runs alongside fetch and checkout. When naming takes longer than checkout, the setup script now waits for it.

## 2026-12-13 — Remote landing worktree cleanup and failure guidance

- Remote landings clean up abandoned worktrees and leave temporary checkouts out of overlap reports.
- A remote landing that rebases and then fails its check or push no longer leaves its temporary worktree and branch on the host.
- When a remote landing loses its connection or exits without a result, the message explains how to check whether it landed before retrying locally.

## 2026-12-13 — Auto supports Claude one-year setup tokens when paid extra usage is off

- Auto can now select Claude one-year setup-token accounts once a recent turn's rate-limit telemetry confirms paid extra usage is policy-disabled (or capped at `$0`), instead of rejecting them as `funding_unverified` because setup tokens lack `get_usage` scope.
- Workspace funding checks for setup tokens validate the full settings and environment guard (including Bedrock, Vertex, and Foundry) without spawning extra Claude CLI subprocesses, and Auto-funded turns stop immediately if paid overage turns on mid-turn.
- Regular Claude sign-ins with a `$0` monthly spend cap (and `spend` disabled) are also recognized as included quota.

## 2026-12-13 — A new look for CodeShip and clearer provider limits

- Start a thread under a new sailing illustration. The two-sail icon, charcoal theme, sidebar and thread details share a quieter look.
- Hover over or focus **Usage** to compare the remaining limits of multiple providers. An exhausted Claude session no longer hides an available Codex allowance.
- Open **Release notes** from the sidebar or command palette, even with no conversation open.
- Switch Work and Fleet pages from a compact menu on narrow screens. Monitoring controls and extension tabs have room of their own.
- Pasted pairing tokens stay masked on screen.

## 2026-12-13 — More reliable image draft checks

- The browser test for keeping a new draft after an image-only send fails now waits for image preparation and the first send request.

## 2026-12-13 — More accurate failure reports

- Failed background commands appear separately from failed subagents. A command shown in chat and recorded by its runner counts once.
- Busy days keep a compact record of each failure after the daily detail limit. Updates recover older records where the original evidence is still available and flag gaps where it has expired.

## 2026-12-13 — Long chats can keep working past 1,000 tool calls

- Interactive runs now default to a 10,000-call ceiling and check progress every 1,000 calls, continuing in place when recent settled calls succeeded with distinct inputs. Repeated failures, repetitive polling, and explicit lower limits (including a configured 1,000-call cap) still stop the run.
- When an interactive run reaches its tool limit, queued messages wait so you can resume the interrupted task first.

## 2026-12-13 — More room for controls on small screens

- On narrow screens, Projects, Scheduled tasks and Usage now give their controls a separate row so you can read the title and reach every action. Project filters fit in two columns on the smallest screens.

## 2026-12-13 — Keep repository counts steady when a linked machine stops answering

- CodeShip remembers a linked machine’s work for up to ten minutes after its last valid report. A restart or a revoked link clears the old counts immediately.
- Automatic repository limits now wait for a complete set of fresh capacity reports.

## 2026-12-13 — Reliable preview server checks

- Preview server tests now use simulated process IDs consistently, so a matching Windows test worker ID can no longer make a safe test stop fail.

## 2026-12-13 — Keep remote tasks running after an unreadable launch reply

- CodeShip follows the original remote task when a launch reply is unreadable. If it cannot confirm the outcome, it shows a link to the remote thread and leaves the child running.
- Concurrent retries share one repository slot. Cancelling a task also ends the wait for its next launch attempt.

## 2026-12-13 — Windows command output

- Fixed a hang when a Windows command finished writing output but kept waiting for input.

## 2026-12-12 — Keep chat folders focused on active work

- Web and desktop hide empty folders and show filed history under Settled. Choose a folder in the sidebar filter to find its past chats.
- Choose **Manage folders** in the sidebar filter to rename or delete a folder even when all its chats have settled. Deleting a folder keeps the chats.
- Scheduled task groups no longer move chats. Previously auto-filed settled runs leave their folders unless you moved them.

## 2026-12-12 — Child chats start folded on web and desktop

- Expand a chat’s agent count to open any descendant. The count summarizes activity and flags failures. Active children whose parent is elsewhere share one expandable row.
- A saved **Nest child chats** preference still applies. Folding chats leaves them active.

## 2026-12-12 — Auto keeps Claude sign-ins separate

- Claude setup tokens no longer inherit the account, workspace, reset credits or synced skills of a browser login in the same folder.
- Auto records why it skipped other accounts separately from the selected account’s funding check.
- This version can open runs when a newer linked server sends unfamiliar routing details. Auto stops after 32 refusals to avoid retrying accounts that already declined the turn.

## 2026-12-12 — More reliable Auto model selection and recovery

- Auto skips Gemini models that share an exhausted Antigravity allowance and keeps models with separate quota available.
- Automatic recovery sends a continuation prompt when a provider needs one.
- Auto gives Codex time to verify the active account before starting a turn.

## 2026-12-12 — Auto can use Claude’s streamed usage readings

- Auto can compare Claude’s five-hour and weekly allowances without waiting for a usage check that a setup token can’t provide.
- Weekly readings stay useful after ten minutes. Auto allows less room as a reading ages and stops using it at reset.
- CodeShip keeps usage readings across a restart when it can verify the same login. Separate Claude setup tokens keep separate allowances.

## 2026-12-12 — Sign-in guidance when Auto skips an account

- Auto explains how to verify a plan when a shared ChatGPT connection lacks a workspace ID or a Claude setup token leaves extra usage unverified.

## 2026-12-12 — Find recurring automation problems

- The Needs you panel groups unresolved agent runs by cause after two Chat Doctor passes or six hours. Expand a row to open the affected chats. These reports leave the decision count unchanged.

## 2026-12-12 — Capacity replay includes recent landings

- Repository capacity replay now counts successful landings from both versions of the landing journal. Only local records with phase data contribute to the recheck rate.

## 2026-12-12 — Keep related agent chats together

- Launch tools accept a shared work key, a kind and a round. A child chat inherits its parent’s work key by default. Scheduled runs carry the task’s identity.
- Existing active chats gain a key when a parent, task, linked issue, pull request or title identifies the work.

## 2026-12-12 — Steadier cleanup in the Windows Claude account test

- The Claude account isolation test can retry cleanup if Windows briefly locks either temporary folder.

## 2026-12-12 — One usage row per Claude setup token

- Usage counts a Claude setup token shared across machines once, even when the machines use different account names or omit the email. The weekly total uses the latest reading.

## 2026-12-12 — Queued Codex messages

- Fixed a race that could leave a finished Codex turn marked as running and block the next queued message.

## 2026-12-12 — Worktree delegation from No project

- When a delegated task requests a worktree in a project that cannot provide one, CodeShip asks for the repository's `target.projectId` before creating the child chat.

## 2026-12-12 — Check failure capture without filing test incidents

- Run `t3 report-failure --audit` to check five capture paths in memory and compare recent failed operations with local receipts. The audit returns counts and pass results without changing the app database.

## 2026-12-12 — Failure counts during a burst

- Added a regression test that checks every failure is counted once when a daily limit sends later attempts to overflow. It also checks that a new day or a different error code starts with full detail.

## 2026-12-12 — Lighter file previews

- Office, archive, image and large text previews load less code before they show a file, and start faster, most noticeably on slow or busy machines.

## 2026-12-12 — New chats start while an automatic update waits

- Your first message in a new chat can start while CodeShip waits for other chats to finish before an automatic update. You no longer need to click **Send now**.

## 2026-12-12 — Check database upgrades across gaps in migration history

- Compatibility checks now recreate the previous version’s database even when a lower-numbered migration ships later.

## 2026-12-12 — Check a shared task on linked machines

- Run `t3 environment task-status <task-id> --peer <environment-id>` to check when a shared task last ran or skipped. Repeat `--peer` for more machines. The JSON output distinguishes a missing task from a machine that could not answer.

## 2026-12-12 — Linked tasks report the selected model options

- Delegating to another machine now shows the options selected there, including reasoning effort. Retried requests return the same selection.

## 2026-12-12 — Keep a local record of failed attempts

- Failed turns and required operations remain visible after a retry succeeds. Ordinary nonzero command exits stay out of the incident queue.
- Use `t3 report-failure --summary` to see daily counts. The new `t3 failure-receipts` command returns a bounded page of redacted records for incident review.

## 2026-12-12 — Faster previews for long Word documents

- Long Word documents open with less processing while keeping their lists, styles and section settings.

## 2026-12-12 — Scheduled maintenance uses Auto

- Scheduled maintenance can use any eligible provider with available quota. Weekly upstream sync requests deep reasoning. Schedules and spending limits stay the same.

## 2026-12-12 — Check which machines can read ThreadPage

- Manual steps shows failed reads by machine alongside your list and flags stale results. A refused token links to the affected machine’s settings.

## 2026-12-12 — Distinguish model option refusals

- Incident reports distinguish a provider rejecting an advertised option from a request for an unavailable option. Reports without catalog evidence keep their original grouping.

## 2026-12-12 — Lint from a package directory

- Contributors can run lint from a package directory and get the same CodeShip rules as at the repository root.

## 2026-12-12 — Pinned checkout tests on macOS

- The test for installing dependencies at a pinned commit now works when the temporary folder is reached through a symbolic link.

## 2026-12-12 — Command launchers no longer depend on startup order

- Maintenance for macOS and Linux: each part of the server that runs commands now takes the process launcher set up for it, never the one another part set up first. Windows still shares one command worker (AB#12256).
- Maintenance: two tests of command time limits no longer fail when a Windows test machine starts a process slowly (AB#12494).
- Maintenance: the test that keeps background Git apart from user Git waits for every start, so checks on a Mac no longer fail on a slow lookup (AB#11657).

## 2026-12-12 — Queued prompts can switch accounts when usage runs out

- With switch-and-resume enabled, CodeShip checks account availability again when a prompt reaches the front of the queue, including after a wait for a repository slot. If every eligible account is full, the prompt stays queued.

## 2026-12-12 — Recognize quoted model option refusals

- Delegated launches now recognize the provider's quoted option error. Codex, Claude and ACP report whether the catalog offered a refused effort when they can verify it.

## 2026-12-12 — Scheduled tasks keep their place when a repository is busy

- When a repository fills up, a waiting scheduled task keeps its place across retries. A recurring task can no longer take the last slot ahead of an older recovery check on the same server. Other repositories continue to run independently.

## 2026-12-12 — Check scheduled tasks at a glance

- On web and desktop, Scheduled tasks and the Scheduled sidebar show each task’s health, last successful run and ten recent outcomes. Expand a healthy group to inspect its tasks.
- Fixed-time tasks appear as Late when they are over a minute overdue and no check or run is in progress. Linked machines show health as of their last successful update.

## 2026-12-12 — Keep each retry's original failure

- Failure reports preserve the original cause when a provider updates the same turn during a retry. Replaying a report after recovery keeps the same incident fingerprint.

## 2026-12-12 — Report feedback about shared task checks

- `t3 feedback` now accepts `t3 environment task-status` as a subject.

## 2026-12-12 — Read 1Password secrets without desktop prompts on macOS and Windows

- Choose **Service account** in **Settings → Secrets** to read a dedicated vault while the 1Password app is locked. Existing desktop connections keep their approval settings.
- If Claude cannot read its API credits key, CodeShip shows recovery steps for your selected 1Password sign-in method. Your subscription stays available.
- If a voice key is unreadable, CodeShip points you to **Settings → Voice** and confirms that no audio was sent.

## 2026-12-12 — More time for active worktree setup

- Delegates pinned to a commit can start after a long setup that keeps reporting progress. The wait stops after 10 minutes of silence or 30 minutes overall.

## 2026-12-11 — Recheck funding when Auto switches accounts

- Auto checks that the chosen account, model and workspace still have included capacity when a turn starts, including after a retry or handoff. If funding cannot be verified, the turn waits or reports why it could not start.
- Automatic retries and background writing skip Gemini API-key and Agent Platform accounts. Paid Claude extra usage no longer counts as available plan capacity.
- Auto keeps the task’s model requirements when you edit or resume a queued message, switch accounts or change workspaces. If CodeShip cannot verify a switch, it leaves the current turn and queued message in place.

## 2026-12-11 — Scheduled Auto routing and quota diagnostics

- Auto can use verified Codex subscriptions when Codex reports its built-in ChatGPT backend URL. Scheduled quota skips record why Auto excluded each account.

## 2026-12-11 — Auto rechecks alternate accounts

- Auto rechecks stale provider status before routing work. If an account refuses before receiving the prompt, a recovered alternate can take the retry after Auto verifies its funding.

## 2026-12-11 — Confirm billing before using Claude API credits

- Existing and new accounts need a local billing confirmation in Usage before CodeShip can use API credits. Check the key, promotional balance and payment settings in Anthropic Console first.
- If your key expires before the grant ends, you can confirm billing for the replacement key against the same grant.
- Try again releases plan holds only. Check API credit is a separate, potentially billable action in chat and Usage. A reported charge disables credit use until you review the account and explicitly lift the stop.

## 2026-12-11 — Keep completed Claude work when a grant reaches its limit

- CodeShip keeps a successful answer and blocks the next call at the grant limit. Background requests and credit checks with missing prices are priced again when rates return. Missing token counts still stop the account.
- Usage now counts reported tokens as soon as a background request or credit check finishes, even when the request fails. Correcting a grant date preserves token counts that are still waiting for prices.

## 2026-12-11 — Delegated Codex tasks recover from workspace routing outages

- Codex retries temporary workspace routing failures and can resume delegated work after a longer outage. The child's chat shows the scheduled retry time, and Stop cancels the retry. If recovery runs out, the parent gets the failure and the run ID it can use to resume the child.

## 2026-12-11 — Start delegated reviews at the requested commit

- Pass a full commit SHA with worktree isolation to start a delegate at that revision, including in another project or on a linked machine. Pinned delegates wait up to 10 minutes for setup. A timeout leaves the setup action running.

## 2026-12-11 — Delegated reviews follow the target checkout

- Reviews can name another local checkout and its commit. Follow-up rounds check that checkout, and shared reviewers can record a verdict for the commit they reviewed.

## 2026-12-11 — Safer automatic recovery

- CodeShip limits automatic recovery to one retry per request. When switching providers, it starts a fresh session with a short summary and leaves the raw transcript behind.
- When allowance runs low, unattended retries wait. Chats you started remain eligible.

## 2026-12-11 — Timed tasks respect chat account limits

- When a timed task continues a chat whose account is out of usage, it can use an eligible fallback account with room. If all eligible accounts are limited and a reset is known, the task skips that occurrence and shows the reset in run history. Interval schedules keep their usual cadence.

## 2026-12-11 — Landing checks get CPU priority on managed Linux servers

- Checks holding the landing turn get more CPU time under contention. Landing metrics compare weighted and unweighted checks and flag days when the median slows down.

## 2026-12-11 — Manual-step review usage

- Provider usage from manual-step reviews and repeat reviews is now attributed to the request that triggered the model call.

## 2026-12-11 — Repository slots on offline machines

- When a linked machine misses a capacity check, its repository slots are parked if its last successful answer is at least ten minutes old. This can happen on the first missed check. New work can use the slots. Capacity reports and refusals show parked threads and the age of the answer. Returning work counts again and keeps running even if the repository temporarily exceeds its limit.

## 2026-12-11 — Linked environments explain why a peer call failed

- Linked environments report an offline relay and tell you to bring the machine or app back online. Peer tools distinguish handshake failures, malformed replies, invalid tool results, and confirmed version differences. Handshake errors explain when the tool was never sent.

## 2026-12-11 — Queued messages resume after provider failures

- Chat messages, pull request updates, and delegated completions keep their queue order. After a lost connection or provider overload, automatic recovery retries the failed turn before starting queued work.

## 2026-12-11 — Quota-aware Auto honors routing tiers

- Auto prefers the requested capability tier for new work when an eligible model has room.
  If that tier is unavailable, Auto can use another tier that meets the requested minimum.

## 2026-12-11 — Review threads can run landing and check tests

- Review threads can run tests for the landing and changed-files scripts through the managed command runner and keep their verification receipts.
- Commands that reference protected scripts require an implementation thread unless every step is a focused test or an allowed read-only command.

## 2026-12-11 — Loop guard distinguishes tool inputs

- The run loop guard counts failures separately for different tool inputs, such as searches in different folders or lookups for different issues. It can still stop a run that alternates between the same failed calls or repeatedly fails when the provider omits the input.

## 2026-12-11 — Scheduled Auto tasks respect vendor exclusions

- Scheduled tasks on Auto now skip a run when no eligible provider remains after applying vendor exclusions. A task can still use another model on a provider that offers several vendors. If an eligible account is out of usage, the existing reset and retry rules still apply.

## 2026-12-11 — Idle interval tasks run less often

- Interval tasks that confirm there is no work can wait longer between runs, up to two hours. Finding work or choosing **Run now** restores the regular interval.

## 2026-12-11 — Chats that changed nothing can settle

- A chat whose worktree is clean and still holds exactly the files it started with now settles without a check or test receipt, since there is no work to verify. Scheduled runs that look around and find nothing to do no longer stay active in the sidebar.
- When the settle gate refuses a chat, it now lists the `t3_command_run` receipts it saw and says why none of them counted, so the agent knows which check to run.

## 2026-12-11 — Quota-aware follow-ups for weekly upstream sync

- The weekly upstream sync uses quota-aware Auto when it starts a follow-up chat, so it can select an account with available usage.

## 2026-12-11 — Windows CI stall diagnostics

- Windows landing checks report the job minute of unusually slow tests with recorded timings and show process activity around those delays.

## 2026-12-11 — Windows review test cleanup

- Every scoped checkpoint replay test workspace retries briefly when Windows reports its directory busy during cleanup and tolerates a directory that is already gone.
- The assignment-isolated Claude review tests release their services before removing the temporary workspace.

## 2026-12-11 — Compare hosted Windows checks with local replays

- Maintainers can measure Windows check times and compare results on the same public commits
  without uploading a branch or starting another Actions run.

## 2026-12-11 — Git timeouts during workspace recovery

- Workspace recovery retries Git reads once after a timeout. If Git still times out while recovering a missing folder, the terminal reports the timeout and asks you to retry. An existing folder still opens so you can inspect it.

## 2026-12-10 — Auto can choose an account for branch names and background text

- In Settings → Providers & models → Models, choose Auto for titles, source-control writing or review guides. CodeShip uses the workspace’s cached provider availability and allowances to choose an eligible account and model before sending the request.
- When an account refuses a background request because its allowance ran out, CodeShip can retry on another eligible account. An available credit balance on the account that just refused the call can no longer send the same request straight back to it.

## 2026-12-10 — Storage cleanup removes large checkpoint backlogs in bounded steps

- Storage cleanup deletes a deleted thread's checkpoint refs in batches of 1,000 instead of one transaction per repository. A repository with tens of thousands of leftover checkpoints no longer times out on every sweep: each batch keeps its progress, and the next sweep continues from where a failed one stopped. Symbolic checkpoint refs are still removed without touching their targets, and refs outside the deleted threads' checkpoints stay untouched.

## 2026-12-10 — A landing whose local check fails cancels its GitHub Windows run

- Maintainers: when the local check before the queue, or the one under the turn, fails, the landing now cancels the `windows-check-fork.yml` run it dispatched instead of only ceasing to wait, so the Windows runners go free for other landings. A run GitHub has not listed yet is looked for up to two minutes. A cancel GitHub refuses is logged and never changes the landing's result; a run that already finished, a push run of `main`, and another lander's run are never cancelled.

## 2026-12-10 — Landing checks fail fast outside the turn and run directly affected tests first

- Maintainers: `scripts/check-changed.ts` now separates fail-fast mode (`CHECK_CHANGED_FAIL_FAST=1`) from `T3_LANDING_TURN` so pre-wait and speculative landing checks stop remaining test groups and slow steps at the first test failure while static checks still finish and slot priority stays with the turn holder. `CHECK_CHANGED_FAIL_FAST` is stripped from spawned step and test environments, and landing records in `t3-landing/landings.jsonl` record `checkMode`.
- Maintainers: `scripts/check-changed.ts` and `scripts/lib/cached-tests.ts` now run `node --test` suites before the Vitest step and move server test groups holding an edited test, an adjacent test, or a test referencing an edited file by non-module relative path or `@test-input` to the front of their balanced server chain without changing group membership, chain loads, or cache keys.

## 2026-12-10 — One Limits row per Claude subscription

- **Usage → Limits** counts a Claude subscription once across machines, including when a machine reports usage without an email address.

## 2026-12-10 — A full machine sends delegated work to a free linked machine instead of refusing it

- `delegate_task` now picks a machine before this machine's seats and repository cap are checked, as new worktree threads already did. A full machine no longer refuses work a linked machine with free seats can run, and a task you send to a named machine is never refused by this machine's seats.
- Machines with healthy memory are ranked by a free implementation seat first, then by free landing checkouts, how many seats are taken, and CPU load. A linked machine with every seat taken is skipped. Windows machines are ranked by their measured CPU use instead of counting as idle.
- A chat's work that is not pushed yet no longer keeps its delegations here: when a linked machine wins, the chat's own branch is pushed so that machine can start from it. Work on a default branch or a detached HEAD, a branch whose push would land on a default branch, or a push that fails, still starts here.
- A delegate with no role, the general role, or a role whose model is set in Settings, can now go to a linked machine, which picks that role's model from its own settings. A child of an implementation chat still starts on that chat's machine unless it is short of memory, and a task you asked for yourself still starts here.

## 2026-12-10 — Check again after a lost desktop installer

- When the downloaded desktop installer goes missing, the update button in the sidebar and Settings now offers Check again instead of disappearing.
- A download the updater reports without an installer file now shows as a failed download you can retry, instead of an update that says it is ready but cannot install.

## 2026-12-10 — Queued wakes in Auto threads no longer fail with unresolved Auto selection

- Fixed a race in Auto threads where queued delegated-task or background-command wakeups, queued unpinned or edited messages, and internal server wakes inherited `quotaAwareAuto: true` onto the starting run and failed with "Auto could not select a provider: This server could not resolve the Auto selection." Started Auto threads now resolve their run selection cleanly while keeping Auto enabled on the thread, preserve queued Auto reroutes while Auto remains on, and strip stale Auto routing when the user manually pins a model.

## 2026-12-10 — Landing checkouts respect Git worktree locks

- Landing cleanup preserves unrelated worktree registrations and locked legacy checkouts. Landings can use another warm slot when the preferred checkout is locked.
- Warm checkouts can recover after file checkout is interrupted. A pre-turn check reports the paths and reasons when all warm slots are Git-locked. Existing locks marked `initializing` are preserved because users can set the same reason.

## 2026-12-10 — Landing checks skip an unchanged install and report cache hits

- Maintainers: a landing's warm checkout stamps the install it holds (every `package.json`, the lockfile, workspace and settings files, patches, local tarballs, the files of `file:` directory dependencies, the install command and the Node version). A check in a reused checkout with the same stamp skips `vp i`, and a reset that prunes a `node_modules` drops the stamp; if that check then fails, the landing installs in full and checks once more, so a skipped install never fails a landing.
- Maintainers: the check under the turn first tries the warm checkout its pre-wait check used, which holds that commit's install and caches.
- Maintainers: each landing record counts the installs its checks ran or skipped and, when `check:changed`'s metrics file reports them as `testCache: { hits, misses }`, the test groups it replayed from cache or ran. `node scripts/landing-metrics.ts` shows both per day with their rates.

## 2026-12-10 — Cancelled landings no longer leave locked overflow checkouts registered

- A landing cancelled while Git was still creating its temporary overflow checkout left that checkout registered and locked, and `git worktree prune` skips locked entries, so `git worktree list` kept growing. Removing an overflow checkout now unlocks that checkout's own registration, however far Git got, so the prune that follows deletes it. Other worktrees' locks are untouched, a checkout someone moved elsewhere keeps its lock, and a cleanup that cannot ask Git keeps the checkout marked so the next landing retries it.

## 2026-12-10 — Changes waiting to land no longer refuse new starts

- Two finished changes waiting to land no longer refuse an implementation start with `landing_buffer_full`: one stale pull request could stop every agent start in its repository. The landing backlog no longer blocks a start; the existing machine and repository capacity gates and red checks on main still apply. A reviewer's or drain schedule's send still passes red checks on main when its chat has a change under way, ready or sent back for rework.
- A change counts as waiting to land only when it is ready and not landed yet: an open, non-draft pull request not blocked by requested changes, a missing required review, failing or still-running checks, conflicts or a required rebase, or a review round in which every reviewer recorded an approval and whose change no merged pull request or successful landing turn has landed since. Since the landing script lands the checkout it runs in, a landing counts only as a command task (`t3_command_run`) started in the chat's own checkout (its project's root when it has none): a provider's own shell records neither where nor when a command started, so a landing run there proves nothing and its change stays counted until its chat settles. A delegated chat lands through the chats above it only from a checkout of its own, and their landings count only as a landing command started in the delegated chat's own checkout (paths compared with their case). Their landings of their own branch and merges do not prove the change landed, so it stays counted until its chat settles. A review still running (including a newer round after an approval), asking for changes or ending without a verdict, an approval beside another reviewer's veto in the same round (a reviewer that failed or was interrupted vetoes until the retry that replaces it answers), a draft, a conflicting pull request, a red pull request, a chat a landing command landed but not settled yet and a reviewer's own chat are no longer counted.
- A chat with an open pull request waits on that pull request, not on a review beside it, and a pull request merged as recorded on any chat, deleted ones included, or found not up for merge by a later sync on a chat that is still synced, no longer counts as ready on another; the last sync of a deleted, archived or settled chat, or of a dismissed link, does not hold back a copy still synced, copies are matched by the pull request's canonical identity, so one server's links agree however they spell its host, and a link that does not match the pull request link format in every field, the dates of a synced link and its merge date included, proves neither a merge nor a block; a chat whose own link does not (a JSON `null` included), or whose review date does not parse, is passed over, while a merge its other links record still counts. A merge recorded at the instant of an approval landed it, and a merge recorded on any chat lands the earlier reviews of every chat linking that pull request, one whose own link has not synced yet included; a stale open copy of a merged pull request no longer hides a later review. A stack pull request a chat dismissed lands its reviews only when its own copy saw the merge, dated by the earliest record of that merge, so a later merge elsewhere or a late sync no longer lands a review that came after it. A landing counts only for a successful command that runs nothing but `node .github/scripts/landing-turn.cjs land` (or `land-rebased`) with plain or literally quoted arguments and output redirections, directly or as the one quoted script, with no quotes inside it, of a plain one-line `bash -c` or `pwsh -Command` wrapper: any other shell syntax could move, end or mask the landing in bash or PowerShell, so such a command proves nothing and its change stays counted until its chat settles. A landing command is dated by when it started, so a review finished while it ran still counts, and it stays proven after the command runner prunes its record; a parent chat's landing record that cannot be read proves nothing and holds up no other chat; a landing between the reviewers of one round leaves that round's veto standing. A review is dated by when it finished.
- A pull request now records when it became ready to land, so one linked long ago as a draft does not jump ahead; one already ready keeps the age it was linked with, and one that another chat's copy found blocked is ready only since it was found up for merge again, even after that copy recovers, since each link now remembers when it was last found blocked, and never from a pass recorded before that block. Sends held for a full repository start the change that has been ready longest first, ahead of older sends, since landing it frees a seat. A delegated chat's ready change moves the chat it lands through ahead when it works from a checkout of its own, or its own send when that chat has none waiting or cannot start, the reviewer's send that lands it starts ahead of that chat's other sends, and a chat, pull request link, reviewer or command record that cannot be read no longer holds up the line; a chat with an unreadable reviewer record, or one that parses but is no reviewer record, is passed over, so a veto that cannot be read approves nothing. Checking for changes under way still scans the chats that link any pull request, but decodes only the links with the same pull request numbers and then compares their canonical identities, so it stays quick with many chats.

## 2026-12-10 — A chat whose worktree folder is gone no longer settles with unlanded work

- Automatic settling no longer treats a chat whose worktree folder was removed as finished on sight. It checks the chat's branch in the project's repository, first locally and then on the remote. A branch that reached the default branch, or whose merged pull request ends at the branch tip (a squash merge), settles as before. Work that has not landed is parked, with its tip kept under a private ref, so it stays recoverable and holds no slot. A check that fails is retried a few times and then left open with one logged finding; it is never counted as landed.

## 2026-12-10 — A locked 1Password no longer disables accounts that can run without its key

- A Claude plan account whose API credits key is a 1Password reference no longer shows **Disabled. Could not read apiKey from its secret provider** while 1Password is locked. It runs on its plan login without spending API credits, and uses the key after you unlock 1Password and click **Refresh** in **Settings → Providers**.
- An Antigravity account signed in with Google runs the same way when its optional API key cannot be read.
- Accounts that need the key, such as pay-per-use Claude accounts and Antigravity accounts signed in with a Gemini API key or Agent Platform, still stop until it can be read.

## 2026-12-10 — Scheduled desktop updates install the checked release

- Scheduled desktop updates download and verify the selected installer while chats are still running. A release published during the wait cannot replace it. A missing or changed installer stops the update before the app restarts.

## 2026-12-10 — Worktree recovery respects held releases and retried forks

- Starting a turn no longer recreates a worktree whose release record is held for recovery; the thread stops with a message instead, and the worktree's lock and files stay as they were.
- Forking a thread whose worktree is waiting to be released now checks that the folder still holds that thread's Git checkout, and refuses the fork when it does not.
- Retrying a fork whose first attempt went through returns that fork again, even if the source thread's worktree was released in between.

## 2026-12-10 — One guard restores missing worktrees, and never deletes leftover files

- Sending a message, starting a turn, opening a terminal, forking a thread, rolling back to a checkpoint and starting a provider session all check a thread's worktree the same way, and only one recovery runs per worktree at a time. Forking from a thread whose worktree was removed now restores it first instead of failing.
- A worktree folder that lost its Git checkout but still holds files is moved aside to a hidden `.<name>.codeship-rescue-<n>` folder next to it, never deleted. When three such folders already exist, the thread stops with a clear message instead.
- Recovery leaves worktrees a person locked alone, keeps CodeShip's own lock, restores a detached checkout at its exact commit, and stops instead of guessing when the last known commit and the pushed branch have diverged. When the restored commit differs from the last one the thread saw, the agent is told so before it continues.
- A recovery that fails is not retried automatically for the same commit; sending a new message tries once more.

## 2026-12-10 — Worktree cleanup survives a reboot

- CodeShip can release an unchanged worktree after a reboot changes its volume’s device number. This also covers worktrees set up or queued for release before the update. Changes to installed files still keep the worktree in place.

## 2026-12-09 — Antigravity stall watchdog honors `CronExpression` schedules and active foreground tools

- Antigravity's native `schedule` watchdog now parses 5-field `CronExpression` schedules (anchoring recurring ticks to the prompt's last stream progress with bounded jitter and a 2-hour cap), so healthy turns waiting on cron intervals like `*/20 * * * *` no longer abort after 10 minutes with `model_request_stalled`, while unfired crons and abandoned prior-prompt crons still behave as expected.
- Antigravity's idle-stall watchdog now pauses while a non-`schedule` foreground ACP tool call (such as `t3_thread_wait`, `delegate_task`, or a long `run_command`) is `pending` or `in_progress`, while keeping native `schedule` calls governed by their bounded deadline and daemon commands non-blocking.

## 2026-12-09 — Antigravity thought_level fallback normalization

- Saved scheduled-task, settings, and Auto selections that still specify Antigravity's legacy `thinking_level` option now translate consistently to `thought_level` across routing (including when the named Antigravity account is enabled), descriptor/UI selection builders, delegation, and ACP session configuration/profile confirmation before sending a prompt, while keeping pre-send value validation strict.

## 2026-12-09 — Auto chats now start atomically on an available provider without showing an empty limited thread

- Starting a new chat in Auto mode now selects an eligible provider before committing the thread and its first message together, so chats no longer flash empty with "Send a message to start the conversation." or leave orphaned empty threads when Auto routing fails.
- Auto-mode threads no longer show the pinned-provider "Every <provider> account is out of usage" banner while another eligible provider can take the next turn.
- Started Auto threads re-routing to another provider no longer carry the previous provider's option IDs (such as Claude `effort`) as cross-provider requirements.
- When Auto has no eligible route at launch, the server now returns the Auto unavailability detail instead of a generic "Failed to launch thread" error.

## 2026-12-09 — `orchestrator_capabilities` marks accounts usage-limited from exhausted meters before the first refusal

- `orchestrator_capabilities` now refreshes stale usage readings for runnable accounts (bounded to 5s when `usage: true` is omitted) before computing `usageLimited` and `limitedUntil`, so exhausted weekly meters mark an account limited before a doomed launch is refused.
- Multi-pool Antigravity accounts whose advertised models are all exhausted now report `usageLimited: true` with the earliest pool reset time and `usage.usageAllowed: false`, and subscription accounts whose provider reports `usageAllowed: false` with no meters are also marked `usageLimited: true`.

## 2026-12-09 — `orchestrator_capabilities` names each model's reasoning option and echoes its search

- Each model option in `orchestrator_capabilities` now carries `role: "reasoning"` when it sets how hard the model thinks (Antigravity's `thought_level`, Pi's `thinking`, Codex's `reasoningEffort`, and the rest), so agents no longer keep their own list of effort option ids. Agent session modes carry `role: "mode"`.
- A result built with `search` now says so at the top level, so a router can refuse a narrowed listing instead of mistaking it for every model.
- Pi's Thinking option, and ACP agents that report their reasoning level under the `thinking` category, are now treated as the effort control everywhere: a usage-limit fallback keeps their effort, role-based delegation sets it, and an effort the agent does not offer is refused before the prompt is sent.

## 2026-12-09 — Maintenance: `check-changed.test.ts` cases no longer time out under load

- Maintainers: the fixture cases in `scripts/check-changed.test.ts` that make two to four whole `check:changed` runs shared one 60-second limit, so on a loaded machine they ran at up to 99% of it and failed landings that changed only a `scripts/` file. Each run is now killed and reported after 60 seconds of its own (180 on Windows), the case's limit covers its runs, the file's unit cases keep the usual limit, and a case that makes more runs than its limit covers fails at once and names the fix.

## 2026-12-09 — Use sdk-ts entrypoint for Claude API-credit launches

- Claude runs using included API credits (chats, restricted reviews, and text generation) now send `CLAUDE_CODE_ENTRYPOINT=sdk-ts` instead of `t3-code`, so Anthropic accepts monthly subscriber API credits instead of returning `Credit balance is too low`.
- A one-time migration clears `Credit balance is too low` exhaustion records that have no grant or charge stop so accounts affected by pre-fix builds recover automatically.

## 2026-12-09 — Keep Claude subscription accounts live when optional API credits keys are locked

- Keep Claude subscription accounts running and authenticated when an optional included API credits key cannot be read from a locked secret provider (such as 1Password), instead of taking the entire Claude account offline.
- Report unavailable provider snapshots as **Unavailable** with their actual reason across Settings, thread notices, mobile, and `orchestrator_capabilities` rather than mislabeling them as **Disabled**.
- Show both subscription account status and a dedicated included API credits status line and row in Settings → Providers & models (web and mobile), and distinguish unavailable/locked API credits from expired credits on the Usage page.

## 2026-12-09 — Keep streamed usage meters for Claude setup-token logins

- Claude setup-token and first-party OAuth accounts whose CLI probe omits `apiKeySource` now accept and preserve streamed `rate_limit_event` usage windows instead of being marked `unsupported`, so weekly-exhausted setup-token accounts show live meters instead of falling back to `Held until ...` refusal banners.

## 2026-12-09 — Codex OAuth refresh failures now fail over with a short cooldown

- When a managed Codex ChatGPT session fails to open because OAuth token renewal fails or times out before any agent work starts, T3.CodeShip now classifies the error as a transient refresh failure (`auth_refresh_failed`) instead of leaving the run stranded without failover.
- Zero-work runs that fail during OAuth refresh automatically fail over to another eligible same-provider account or to the scheduled task's `fallbackModelSelections`, while keeping the account authenticated instead of permanently signing it out.
- Account routing applies a short 5-minute cooldown to an account after an OAuth refresh failure so consecutive scheduled runs skip the failing account until the transient outage passes.

## 2026-12-09 — Each running subagent takes its own machine seat

- A machine's implementation seats now count every running turn in a landing unit, children included, instead of letting up to three children share their landing chat's seat. A busy machine no longer admits more parallel work than its seats allow.
- A chat that only waits on a subagent it delegated (a `t3_thread_wait` or `delegate_task` wait, or an idle chat with an active delegate) lends its seat to that subagent, so delegating work does not cost an extra seat. A chat waiting on any other thread keeps its own seat.
- Idle chats of a landing unit, such as children with unmerged commits, keep only the unit's one seat, so they no longer crowd out the unit's running work.
- A subagent that takes a seat in its landing chat's unit starts on that chat's machine. Repository slots still count each landing unit once, since only the landing chat lands.

## 2026-12-09 — Settings → Diagnostics answers "Why did it die?"

- The server now records what happened around a crash, a freeze, a process stopped for running out of memory, and many clients disconnecting at once, with how much memory was in use and what kind it was. Diagnostics lists the newest of these for the selected environment. Records stay on the server's machine for up to 7 days and at most 200 MB.
- Memory details and the checks on individual agent processes need a Linux server.

## 2026-12-09 — A newer release no longer strands a downloaded desktop update

- When the desktop app finds a newer release after it has already downloaded one, the earlier download stays installable until the newer one starts downloading. Before, the earlier download was dropped at once, so an automatic or manual install was refused and the machine could stay on an old build.
- A refused desktop install now logs why, with the update state, the downloaded and expected versions and any update action already running.

## 2026-12-09 — Surface stopped local Tailscale when a Tailscale-only machine appears offline

- When a saved machine connects only over Tailscale and local desktop Tailscale is stopped, signed out, or not installed, CodeShip now blames this device's Tailscale status instead of reporting the remote machine as plain Offline.
- Connection diagnostics in Settings > Connections and the chat offline banner now point to starting, signing in to, or installing Tailscale on this device, and the sidebar, Machines popover, and Machines table show the local Tailscale state directly.
- On web and mobile clients where local Tailscale cannot be probed, connection diagnostics for failed Tailscale-only routes now suggest checking Tailscale on this device first.

## 2026-12-09 — Drains start on an over-admitted repository, and refusals name their gate

- A scheduled drain (landing or review work) is now judged only by this machine's free seats and memory in the default admission mode too, so a repository already over its cap is no longer kept there by refusing the very work that brings it back down, and the drain no longer waits on peer probes.
- Exempt starts (broken-main fixes and incidents) take their seats at once instead of waiting behind an ordinary start's peer probe, and drains now count them.
- A refused start says which gate refused it: `repo_capacity_full` failures carry `gateFailure` (`machine_full`, `main_red` or `landing_buffer_full`), a start short of memory fails as `memory_short`, and deferred scheduled runs log the gate.

## 2026-12-09 — A delegation to a named machine is admitted by that machine

- `delegate_task` with `target.environmentId` naming another machine no longer gets refused because this machine's repository seats are full or its memory is short. The named machine decides whether to start the task.
- If the named machine declines, the refusal now says it came from that machine, not this one.

## 2026-12-09 — Filter non-actionable usage holds and preserve plan refusal retries

- Usage holds and Needs You now omit disabled, unavailable, and signed-out accounts as well as consolidated Claude subscription accounts whose plan still has room or whose `Check API credit` button would be refused (`grantStopped` or earlier-expiring plan capacity).
- Clicking `Try again` on a consolidated Claude subscription account with an active plan refusal now lifts the plan refusal without running a billable API credit check, and the retry toast only reports `API credit available` when the server actually ran and confirmed an API credit check.

## 2026-12-09 — Prevent thread deadlocks after retiring stalled Antigravity runtimes

- Antigravity turns whose process is retired after answering no longer stay open waiting on background `schedule` tools from the stopped process, so the turn completes cleanly and the next turn starts a fresh runtime.
- Mid-turn prompt steering in ACP now fails cleanly with a new-turn retry instead of hanging forever if the underlying prompt fails or interrupts before dispatch, and `ProviderTurnControlService.steer` enforces an awake timeout so a hung provider steer can no longer wedge a thread's effect queue in `starting`.

## 2026-12-09 — GitManager tests start fewer processes (AB#11344)

- The server's GitManager tests start git the way the server does, without a holder shell around each command, and their test remotes no longer start `git gc --auto` after every push.
- The bundled "createPullRequest pushes the branch before opening its PR" test is now eight tests, and each GitManager test fails once it starts more than 300 git processes, so no test nears its 120 s limit on a Mac where every process start is slow.

## 2026-12-09 — Landing records name the step that failed, and metrics show the waits and the time lost

- Every landing that does not land records which step it failed at (a check:changed step such as lint or test, the install, a timeout, the Windows check, a conflict, a lost turn, a refusal or the remote host), with a hash that matches the same failing checks across landings without naming them.
- `node scripts/landing-metrics.ts` reports p50/p90 of the slot waits, rebase, the Windows wait and the remote phases, the queueing share, and the time lost to every attempt that did not land by status and by failed step. Repeat `--file` to report the whole fleet from each machine's copied records.

## 2026-12-09 — Landing no longer dies with "kill EPERM" on macOS

- A landing that stopped a finished command no longer crashes with a bare `kill EPERM` when that command left an exited, not yet reaped child in a process group of its own. macOS refuses to signal a group of only such processes, and the landing now treats that group as already gone.

## 2026-12-09 — The fork macOS release avoids pools that just missed

- After a hosted macOS pool gives no runner, the next attempt now goes to a pool whose newest outcome is a served job, else one not seen missing, instead of one that missed in the previous run. A pool that served a job hours ago but has missed since is no longer preferred.

## 2026-12-09 — The fork macOS release retries on the pool that last served a job

- When a hosted macOS pool gives no runner, the next attempt now goes to a pool that recently served a job before it rotates to the next one in order. Each miss costs about 15 minutes, so this cuts the waits while hosted capacity is short.

## 2026-12-09 — Move macOS release signing off congested ARM64 runners and add xcode-27 fallback

- Maintainers: **Release (fork) macOS** now routes the isolated `Sign` job onto standard hosted Intel macOS runners (`macos-26-intel` / `macos-15-intel`, falling back to ARM64 pools if both miss) via `release-desktop.yml`'s new `sign_runner` input, and expands the ARM64 pool rotation for `Build` and `Verify` to include `xcode-27` (`macos-26` → `macos-15` → `xcode-27`). This cuts scarce ARM64 runner acquisitions per release from 3 to 2 while keeping `Build`, `Sign`, and `Verify` isolated in separate jobs.

## 2026-12-09 — Zero-work scheduled runs fail over across providers even without a reset time

- When a zero-work scheduled task run hits a provider usage limit that reports no reset time (such as a ChatGPT/Codex sharing limit), recovery now evaluates same-provider failover and the task's saved `fallbackModelSelections` across providers instead of stopping with `no_actionable_reset`.
- Workspace preparation items (`Preparing workspace`) are no longer counted as completed agent work when checking whether a stopped run did zero work.

## 2026-12-09 — Autonomous starts go to idle laptops instead of the busy server

- Automatic placement compares each machine's taken implementation seats with its own seat limit, so an idle one-seat laptop now wins over a server holding a third of its nine seats. Placement used to divide by landing checkouts, which made the server look emptier.
- Auto launches and delegates inheriting Auto can now be placed on a linked machine that supports Auto and reports a usable account. The machine they are sent to picks its own account. If that machine has no account it may use for the project, the work starts on this machine instead.
- A one-machine scheduled task first goes to the online machine with the largest share of its seats free. The project's machine order breaks ties and still decides a contested claim. A machine that does not answer waits behind the ones that do.

## 2026-12-09 — MCP delegation and launch tools now reject explicit null model targets

- `delegate_task` with explicit `target: null` is now rejected before decoding or creating a child thread, instead of silently stripping `null` to `undefined` and falling back to the parent model or Auto.
- `create_threads` (`threads[i].target: null`), `t3_thread_launch` (`modelSelection: null`), and `schedule_task` (`modelSelection: null`) enforce the same validation while omitted targets and harmless optional `null` fields continue working unchanged.

## 2026-12-09 — A failed remote landing probe refuses instead of landing locally

- Maintainers: when `t3.landingRemoteHost` (or `--remote` / `T3_LANDING_REMOTE_HOST`) is set and the landing host fails its SSH probe, `landing-turn.cjs land` no longer falls back silently to a slow local landing. It exits 1 with `remote-refused`, names the fix (SSH trust, host key, missing node or checkout), and records the reason as `remoteFallback` with no host name. `land --local` lands here on purpose. Unreachable or timed-out hosts get one more probe first.
- `scripts/landing-metrics.ts` reports, per day, how many landings ran on the landing host, how many were refused, and why.
- The remote probe and run also find node in `~/.local/bin`.

## 2026-12-09 — Repository slots follow the checkout a chat works in

- A chat now takes its repository slot in the repository its checkout belongs to, not the one its project names. A chat at a project's root counts under every repository it has a command running in, such as one it lands and another it checks, and under its project's repository when it has none. A delegate started from a parent's worktree is checked against the parent's repository.
- A chat at a project's root that starts a command in another repository, such as its landing or check:changed, must first get a slot there, even while it still lands a different one. When that repository is full, the command is refused with the usual full-repository message instead of running over the limit. Retrying a command that already started gives back its task instead of that refusal, also when two retries arrive at once.
- A chat in its own worktree keeps its slot in its own repository while it runs a check or landing in another one, so its own repository no longer looks free.
- A child chat shares its landing chat's slot only when its own checkout belongs to its landing chat's repository, and stays in that unit wherever its commands run. A child working in another checkout leads its own unit there. A child may land a repository its landing chat does not live in, instead of being told to leave the landing to its parent.
- Threads launched into an existing worktree, threads created next to a parent's worktree, and scheduled runs that start a thread in an existing worktree are checked against the repository they will work in. A scheduled run that continues a thread is checked where that thread already works.
- A full repository now holds back only its own queued messages. Messages for a worktree of another repository in the same project, or for a clone of the same repository without its upstream remote, are no longer held behind it.
- A delegate started with the review, research, design, test or general role takes no repository slot. A delegate with no role still takes one. Switching a test or general delegate to implementation gives it a slot again.
- Chats in clones of one repository that answer to different keys, such as a fork without its upstream remote and a clone of upstream alone, now each count against a repository checked under both keys, on this machine and on linked machines, instead of counting as one.
- A chat at a project's root keeps its place in a repository for the rest of its turn after its command there ends, so its next command there in the same turn is not refused. Two commands a chat starts at once in another repository are checked one after the other, so they cannot both take its last free slot.
- A delegate started with `isolation: "worktree"` is checked against its project's own repository, where its new worktree lives, not against its parent's checkout.
- A chat at a project's root that is switched to implementation, or is woken to start work, is checked in its project's repository, where it works once its older commands end, and in each other repository its turn works in, each against that repository's own limit. A finished change waiting to land counts under the repository it lands in, also when it waits as a ready pull request with no landing running.
- Starts that are still being admitted count once under every key of their repository, and a start that joins a unit already counted in that repository, such as a wake of a chat that already holds its slot there, holds back no extra seat or slot while it starts. A child sharing its landing chat's seat that moves into another repository still holds back a slot there.
- A chat at a project's root with a turn running and no command of its own yet stays counted at its root, so a full repository no longer looks free while it works there.
- A start that works in several clones of one repository, such as a fork without its upstream remote and a clone of upstream alone, holds back one slot there, not one per clone.
- A child that shares its landing chat's seat is checked against the landing rules of the repository it adds a slot to, while machine capacity checks only the seats it adds. Draining work stays exempt.
- A ready pull request on a forge served from a host with a port, such as a self-hosted Azure DevOps or Gitea server, now matches its repository and counts as finished work waiting to land.
- A running chat taking a slot in a second repository waits behind that repository's idle chats like any other start, instead of skipping them because it already holds a slot elsewhere. The same holds for a passive chat switched to implementation.
- Subagent runs are looked up through an index, so slot counting stays fast with many runs.
- A chat at a project's root whose command into another repository is refused because the machine ran short of memory while it waited is told memory is short, instead of being told the repository is full.
- A chat or child that already counts under one key of a repository, such as a fork without its upstream remote, and starts work in a checkout that also answers to the upstream key now waits behind that key's idle chats, instead of being treated as already holding a slot there.

## 2026-12-09 — Auto-settle never-started cancelled agent launches on sweep and `t3_queue` cancel

- Agent-started and scheduled threads whose initial queued run was cancelled before starting (`status: "cancelled"`, `latestRunStartedAt: null`, zero executed runs, zero turn items) now auto-settle with reason `cancelled_before_start` after a 5-minute grace window without triggering unmerged-work holds, releasing their live worktree ownership hold while preserving the recorded worktree path.
- `t3_queue(action="cancel")` now accepts `settleIfUnstarted` (defaulting to `true` for agent callers, `false` for human UI cancels) to atomically cancel and settle a never-started launched thread under the thread lock, returning `{ sequence, cancelled, settled }`.
- Human-started drafts and threads that executed at least one run before a later cancellation remain untouched.

## 2026-12-09 — Ship skill no longer auto-settles human-started threads unasked

- Updated `.agents/skills/ship/SKILL.md` so finishing a shipment settles the current thread only when owned disposable worktree release is confirmed (or none remained) and either the user explicitly asked to settle/close it or the thread was started by an agent/automation (`createdBy !== "user"`).
- Human-started interactive chats now stay active after shipping so you see the final report instead of having it hidden in Settled, and threads whose worktree release failed and stayed retained are not settled prematurely.

## 2026-12-09 — Scheduled Auto runs stop repeating usage-limited accounts

- Scheduled Auto runs now keep usage-limit refusals across occurrences even when a provider rejects before prompt send or reports a stale/missing reset time, falling back to a bounded cooldown and moving to another account or model pool with room.
- Scheduled Auto tasks (including tasks continuing an existing Auto thread) skip occurrences cleanly as usage-limited when every eligible Auto route is out of usage, even when the next reset time is unknown, and no longer prematurely probe and lift fresh refusals within an hour.
- Added a per-account gauge (`t3_scheduled_consecutive_limited_starts`) and warning log when consecutive scheduled runs fail with a usage limit.

## 2026-12-09 — SQLite worktree ownership tracking

- Added SQLite worktree ownership tracking (`workspaces`, `worktree_owners`, `worktree_backups`, and `codeship_worktree_owners_v1`) with `BEGIN IMMEDIATE` lifecycle transitions, per-worktree singleflight serialization, boot-epoch crash reconciliation of stale `releasing` rows, live-owner migration backfill, and one-shot legacy release receipt import support (AB#11448).

## 2026-12-09 — Storage cleanup tolerates slow Git on loaded machines

- Releasing a finished worktree no longer fails when Git is slow to report the worktree's admin folder.

## 2026-12-09 — Storage cleanup no longer mistakes a new checkout's index refresh for a Git lock

- Storage cleanup waits for the server's own background index refresh of a newly created worktree before checking `index.lock`, so a just-created checkout is no longer reported as "Git index is locked" while that refresh swaps its index in.

## 2026-12-09 — Tailscale HTTPS routes recover automatically after startup and Tailscale restarts

- When T3.CodeShip starts while Tailscale is stopped, restarting, or temporarily unreachable, it now keeps retrying in the background and adds its Tailscale HTTPS route automatically once Tailscale is back online instead of leaving the machine unreachable until a server restart.
- Missing Tailscale HTTPS routes (after a Serve reset, a restart race, or another server shutting down cleanly) are now restored automatically while routes held by other live servers or apps are still left untouched, and changes in why a route cannot be added are logged.

## 2026-12-09 — Cut over worktree release tracking to SQLite and remove sidecar receipts

- Cut over `storageCleanup`, `ProviderTurnStartService`, `CheckpointRollbackService`, `restoreMissingWorktree`, `GitVcsDriverCore`, `worktreeRelease`, and CLI `release-worktree` / `release-queue` / `backups` onto `WorktreeOwnershipStore` in SQLite, enabled one-shot startup import of legacy release receipt JSON files on server boot, and deleted `worktreeReleaseReceipt.ts` (AB#11448, AB#11449).

## 2026-12-09 — Worktree release now supports finished provider-native subagents

- `t3 thread release-worktree` and storage cleanup now accept runless provider-native subagent threads (`thread:subagent:*`) that share a checkout once every recorded native subagent run on their parent has finished (including Antigravity native subagents that finish in `idle` with a `completed_at` timestamp).
- Running, unrecorded, or superseded native subagents continue to hold the checkout safely until complete.

## 2026-12-08 — Preserve Antigravity models during transient empty-catalog responses

- Antigravity now keeps its cached models, learned thinking levels, and Auto runtime mode under a warning status when a session opens with an empty model catalog during a transient Google backend or DNS outage, instead of clearing the model list or locking the account in a false 5-hour usage-limit hold.
- Fresh Auto chats fail over before sending when an ACP session cannot load its model catalog, pinned chats retry automatically on an extended backoff once the provider's endpoint answers again, and manual model refreshes report an error when zero models are returned.

## 2026-12-08 — Auto mode routes to Antigravity Gemini when Claude and Codex are out of usage

- Auto mode now recognizes Antigravity's `thought_level` reasoning option alongside legacy `thinking_level`, so Gemini Neon models on Antigravity remain eligible for Auto routing and new chats start normally even when Claude, Codex, and Antigravity third-party allowances are exhausted.

## 2026-12-08 — Keep and toggle Auto on started chats, with cross-provider failover

- **Auto** now stays active after a chat starts and can be turned on or off at any time on an already-started chat (web, desktop, and mobile) whenever provider handoff is supported.
- When a started **Auto** chat hits a usage limit and every account of its current provider is out of plan allowance, T3.CodeShip automatically switches it to another Auto-eligible model or provider with subscription plan allowance (never pay-per-use API credits) and continues where it left off, handing off conversation context when crossing providers.
- Sending a follow-up message on a started **Auto** chat keeps the current provider while it has plan room and automatically re-routes via quota-aware Auto if its current provider is limited or unavailable.

## 2026-12-08 — Benign search no-match exits and search queries no longer show as failed tools

- Search commands (`rg`, `grep`, `egrep`, `fgrep`, and `git grep`, including pipelines ending in them and `cd <dir> && <search>`) that exit with code `1` and no error output are no longer classified as failed tools in turn folds, command receipts, wire projections, or the run loop guard; exit code `2+` and stderr errors still report as failures.
- Completed `file_search`, `web_search`, and approval/input request items no longer scan their search pattern or prompt text as tool failure output.

## 2026-12-08 — Scriptable Claude OAuth token CLI and HTTP endpoint

- Added `t3 provider claude-token set --instance <id> [--expires YYYY-MM-DD]` to install or rotate Claude one-year OAuth tokens via stdin through the running server without editing `settings.json`, printing `{"instance":"<id>","status":"installed"|"unchanged"}` with distinct exit codes.
- Added `t3 provider claude-token status` (and `--json`) to inspect per-instance Claude token status, fingerprint prefix, and expiry without exposing tokens or emails.
- Added authenticated `providers:manage` HTTP endpoints on `EnvironmentHttpApi` backed by `ServerSettingsService` so token saves serialize cleanly with concurrent settings edits and skip writes when the stored fingerprint already matches.

## 2026-12-08 — Consolidate Claude API credits into existing accounts

- Consolidate Claude monthly API credits into existing Claude subscription accounts with **Use included API credits** enabled by default, automatically migrating legacy separate pay-per-use Claude API credit accounts and their stored keys on startup.

## 2026-12-08 — Runaway demands are recorded against a budget envelope

- A request whose tokens, provider turns, or child chats grow past what earlier requests of its kind used is recorded in `auto_decision_events` for later review. Nothing is stopped or parked.

## 2026-12-08 — Existing-worktree threads keep their branch and recover if removed

- Launching a thread into an existing Git worktree without naming a branch now records the worktree's checked-out branch instead of leaving it blank, so follow-up turns restore the same branch if the checkout is later removed.
- Threads already bound to a managed worktree with no recorded branch (or a detached HEAD) now recreate the checkout from the project's base commit when missing or left with leftover folders, while still honoring release receipts, read-only guards, and refusing to fabricate unmanaged directories.

## 2026-12-08 — Resolve saved fallbacks across enabled provider accounts and record unresolved fallbacks

- When a saved scheduled-task or settings fallback names a disabled, signed-out, or removed account, CodeShip now searches the same model across other enabled accounts of that provider in failover order instead of dropping the fallback, and translates legacy Antigravity `thinking_level` options to `thought_level`.
- Scheduled task runs now record any saved fallback that resolves to no eligible account (with its reason) on both started and usage-limited skipped runs, and surface it in run history across web and mobile.

## 2026-12-08 — macOS fork releases resume completed stages across hosted runner images

- Maintainers: when a macOS `Sign` or `Verify` job misses its hosted runner, **Release (fork) macOS** now switches to the alternate ARM64 image (`macos-26` or `macos-15`) and resumes from the verified `desktop-stage-mac-arm64` or `desktop-mac-arm64` artifact while keeping `Build`, `Sign`, and `Verify` isolated in separate jobs. Also fixed legacy `Verify` recovery requiring unused `verify-unpacked`/`verify-scripts` artifacts and fixed rerun attempt detection when GitHub re-mints higher job IDs for carried-forward upstream jobs.

## 2026-12-08 — Expandable Fix chats list in Monitoring

- Monitoring now shows a collapsed **Fix chats** section under **Weak points** on web and mobile that loads on demand when opened.
- Each row lists the start date, weak point, recorded scope, live status (`Running`, `Waiting on you`, `Settled`, `Chat deleted`, or `Unknown`), an **Open chat** link, and an undoable **Not a fix** action.

## 2026-12-08 — Record Monitoring fix chats

- Monitoring now records each chat started from **Fix root cause** with its weak point, scope, start time, analyzer version, and display snapshot, and exposes them through `monitoring.listFixChats` with live chat status joined on read.
- Existing `monitoring-fix:` chats are backfilled automatically on startup.

## 2026-12-08 — Compute honest before/after counts for Monitoring fix chats

- Monitoring now provides `monitoring.fixOutcome`, recomputing an excluded 28-day baseline (preceding the clicked window and cut off at earlier fixes) and post-fix counts (chats created after the fix chat settled) on read.
- Excludes fix chats and their delegated children from both windows, reports unanalyzed/reopened/deleted integrity counts, holds results while in-scope chats are unanalyzed, and flags analyzer version changes.

## 2026-12-08 — Honest before/after verdicts on Monitoring fix chats

- Settled **Fix chats** rows on web and mobile now display a statistically calibrated verdict from live `monitoring.fixOutcome` counts: **Too early** (with an estimated check-due date), **Not seen in N chats since**, **Lower**, **No change**, **Back** (with a **Fix again** action that links the previous fix chat), **Too rare to measure by trend**, or **Not measurable**.
- Added a 50-peak placebo calibration fixture test in `packages/client-runtime` to guard against overconfident verdicts.

## 2026-12-08 — Per-weak-point share-of-chats-hit sparklines

- Each **Weak points** row on web and mobile now renders a static rolling 7-day SVG sparkline of the share of chats hit (by day settled), with gaps for days under 5 chats, a **Rare** indicator for low-volume codes, and ticks on fix-chat dates.

## 2026-12-08 — One Auto that picks the model itself

- **Auto** now has no settings. It picks the provider, account and model for every new chat, delegation and scheduled task from the usage each account has left, spending the allowance that resets soonest first. Automatic routing — Auto, usage-limit recovery and failover, scheduled-task failover, driver-only delegation and text-generation fallback — spends only plan allowance and never picks a pay-per-use API-credit account; a chat that explicitly names a pay-per-use account still moves to plan allowance that runs out sooner. Settings › Providers no longer has an Auto mode section with a coordinator model, effort or account.
- The model picker shows a route icon and **Auto** instead of a provider icon and account badge. After Auto chooses, it reads **Auto · Opus 5.5** (or whichever model runs), with no effort suffix. Mobile's composer and thread settings show the same.
- Default models (app-wide and per project), delegated-role models, drafts and scheduled tasks saved with the old Auto now use the new Auto. Chats already created, queued messages, scheduled-task fallbacks and background text generation saved with the old Auto stay on the account and model the old Auto chose.
- A task an Auto chat delegates without asking for Auto runs on the model that chat runs on.
- Auto is offered only when the connected machine's T3.CodeShip runs it. Update older machines to pick Auto there.
- Maintainers: removed classic Auto (`autoAccount`, `autoModeProvider`, `autoModeModels`, the `autoMode` capability, `AutoComplexityRouting` and the quota-aware rollout canary). `quotaAwareAuto` is the only Auto flag. A saved `autoAccount: true` decodes as `quotaAwareAuto: true` in pick fields (`ModelPick`: default, delegated-role and scheduled-task models) and as the pinned selection everywhere else.

## 2026-12-08 — One-way machine isolation: signed-out T3 Connect status and shared scheduled task opt-out

- **Settings → Machines & access → T3 Connect** now shows active tunnel status and reachability, and lets you turn T3 Connect off or adjust host-side preferences, even when the desktop app is signed out of T3 Connect (supporting one-way access where other devices reach a host that sees no other machines).
- Added a per-machine **Follow shared scheduled tasks** setting (`followSharedScheduledTasks`, default on) in **Settings → Machines & access** (and mobile **Settings → Maintenance & about**). Turning it off keeps a machine isolated from shared scheduled tasks without having to exclude it on every task.

## 2026-12-08 — Linked machines handle mid-call tool-list notices without false version mismatches

- Linked environment MCP calls (`tools/call` and `tools/list`) now parse SSE streams event by event and match the JSON-RPC response by request `id`, ignoring interleaved server notifications such as `notifications/tools/list_changed` instead of failing with a false version mismatch (AB#10778).

## 2026-12-08 — Plain decimal numbers in spawned Node test fixtures

- Spawned Node test fixtures now write plain decimal PIDs and process priorities via `process.stdout.write` instead of `console.log(number)` or `node -p`, preventing `FORCE_COLOR` ANSI escape codes from breaking numeric parsing on Windows CI.

## 2026-12-08 — Machines popover stays inside the window as resources load

- Opening the **Machines** popover (and other popovers whose content loads asynchronously) now repositions and scrolls inside the window once readings expand it, instead of extending past the bottom edge out of view.

## 2026-12-08 — Bound server traces, pace SQLite checkpoints, and speed up database compaction

- Lowered the default server trace ring from 128 to 8 rotated files (512 MiB total) and removed per-item trace spans in storage cleanup and agent session scanning that flooded the trace log.
- Paced background SQLite WAL checkpoints with a 30-second minimum interval, a 16,000-frame bypass cap, and a 32,000-frame writer autocheckpoint backstop to prevent full-sync storms during compaction while keeping `checkpoint_fullfsync` durability enabled.
- Moved online database fragmentation scans to a traced background reader, skipped online `dbstat` scans above 512 MiB so large databases no longer pin the WAL during compaction, ran global event-store pruning ahead of per-thread passes, and skipped permanently kept `thread.created` rows during event-prune paging (AB#8139).

## 2026-12-08 — Resuming a stopped chat with `t3_thread_send` succeeds cleanly

- Calling `t3_thread_send` with `continuationOfRunId` to resume a stopped run or recover a stalled run now recognizes the projected `"Resumed thread"` notification item instead of failing with `without a durable run projection` after starting the resumed run.

## 2026-12-08 — Vitest browser reconnect reliability

- Browser tests now start cleanly when Vitest reconnects after a dropped initial WebSocket upgrade.

## 2026-12-08 — Delegated workflow participation validates nested keys and clarifies declaration errors

- MCP tool calls now reject unknown nested object keys (such as `workflowParticipation.declaredRounds` or `model` placed directly on a workflow participant) with the unknown path and accepted keys for that object, instead of silently stripping them during decoding.
- Delegating a workflow participant with a missing `declaredBy` task ID or an unknown `participant` now returns distinct, actionable error messages telling the caller whether the declaring task must be created first or which participants exist in the declared rounds.
- Workflow targets that include the local environment's own `environmentId` are now normalized to local targets instead of failing target matching, and agent orchestration instructions clarify waiting for the declaring task's returned `taskId` before passing `declaredBy`.

## 2026-12-08 — Always-on witness declared for CodeShip scheduled tasks

- Declared `Zoro-VPS` as `automation_witness` in `machine-config.json` so `machine-config check` verifies the CodeShip project's always-on quorum witness across all machines (AB#8597).

## 2026-12-07 — Antigravity accounts sign in and stay separate again

- Signing in to Antigravity works again with Google's runtime 1.5.25. It failed with "Could not save the Antigravity sign-in" because that runtime put the sign-in in the system keychain instead of the account's own folder.
- Each Antigravity account uses its own Google account again. With 1.5.25 on a Mac, every account could run as the one in the keychain. Accounts signed in before that update carry over, so you don't need to sign in again.
- If a sign-in still can't be saved, the message says whether to update or to check disk space and permissions, and the server log has the reason.
- Signing out of an Antigravity account also removes the sign-in an earlier runtime saved.
- On macOS and Linux, an Antigravity update that is found to share one sign-in between accounts is not installed.

## 2026-12-07 — Antigravity chats open on a slow disk

- An Antigravity chat no longer fails to open after 90 seconds while Google's runtime is still saving its tool files, which can take minutes on a busy disk. It now has up to four minutes, and one that stops making progress still fails after 90 seconds.

## 2026-12-07 — Claude API credit accounts count only their own spend

- A pay-per-use Claude account's credit is now measured from the sessions that account ran. Plan usage in the same history folder no longer counts against it, so accounts stopped for credit they had not spent become available again by themselves. An account still stops at 90% of its credit, or when its own usage cannot be priced or read.
- A thread moved between a plan account and a pay-per-use account counts only for the part each one ran.
- Two pay-per-use accounts can no longer use the same API key.

## 2026-12-07 — Chats with unlanded work can continue at the repository limit

- A message to an idle chat that already holds an implementation slot starts when fewer chats than the limit are running. Before, enough idle chats with unlanded work could fill the limit and keep each other waiting. New work still waits for a free slot.

## 2026-12-07 — No settled copies of your own chats

- When several accounts share one sessions folder, CodeShip no longer imports a chat it started itself as a second, settled chat. Before, the copy could look like the original had been settled with its work unfinished.

## 2026-12-07 — Automatic Mac updates no longer wait for a missing build

- When the newest release has no Mac build yet, the automatic update installs the newest release that has one. Before, the Mac app stayed on its old version.

## 2026-12-07 — Links open in the mobile app again

- Opening a link to the mobile app, such as a pairing link, failed since the upstream sync of 26 November, because two screens claimed the same address. Links open again, and a test now fails when two screens share one.

## 2026-12-07 — Needs you puts finished threads last and says holds in fewer words

- In the **Needs you** box, threads waiting on you come first, then **System items**, then finished threads, which give way first when the box is short. At laptop height a whole approval fits above them. A long machine name no longer cuts off when a hold ends.
- A held API-credit account now takes a few short lines with a **Check** button, and says the check can be billed right under the account name, where a short box still shows it. The Usage page keeps the full explanation.
- Tab reaches finished threads even when nothing else waits, and a system item that changes in the background no longer takes the keyboard back to the box.

## 2026-12-07 — Threads that need you stay visible above many System items

- When **Needs you** runs short of height, the **System items** group now gives way first: it keeps its heading and its first row and scrolls the rest, so the threads waiting on your answer above it stay readable instead of shrinking to a clipped line.

## 2026-12-07 — Older pairings stay signed in

- A device paired before sign-ins renewed no longer drops its connection 30 days after pairing. Once the app and the host are both up to date, the next connection moves it to a sign-in that renews, with the same access.

## 2026-12-07 — Orchestrator capabilities answer again after a manual start

- `orchestrator_capabilities` no longer fails with an internal server error once an implementation start without a scheduled purpose has been recorded; its recent admission decisions now hold the same JSON the admission journal file does.

## 2026-12-07 — A queued landing also stops on a migration conflict it cannot renumber

- A landing that waits for main's landing turn now ends at once when main takes a migration and the branch's commit changes the migration registry by more than appending to it, so the lander could not renumber it. A branch that only appends keeps its place and is renumbered as before.

## 2026-12-07 — Branch renames finish on a busy machine

- When a branch rename runs out of time halfway, the chat's checkout now moves to the renamed branch. Before, it could stay on a branch that no longer existed, with every file shown as added.

## 2026-12-07 — Threads stopped by an overloaded provider resume on their own

- When Claude answers "API Error: 529 Overloaded" and the turn stops, the thread now resumes by itself, as it already did after a lost internet connection. The first try comes after two to three minutes, and the waits grow while the provider stays overloaded, for roughly four to seven hours in all. Codex and Kimi threads resume the same way when they report an overload.
- A thread you stopped, snoozed, settled or archived is left alone. **Resume** continues an overloaded thread right away, and **Retry threads after network errors** in Settings → Threads → Recovery turns the automatic resume off.
- After a lost connection, a resumed turn that only kept retrying the connection no longer counts as progress, so it can no longer restart at once over and over for up to a day.

## 2026-12-07 — Finish works when an expired login was already renewed

- The sign-in dialog, and Sign in to all on phones, now turn on Finish (or Next) when an expired or ending login has already been renewed, for example in a terminal or in an earlier sign-in. Before, the button stayed off beside "Signed in until" and only Skip worked.
- The list of sign-ins a machine needs no longer repeats an answer from up to 20 seconds earlier, so a finished sign-in leaves the list sooner.

## 2026-12-07 — Notifications no longer cover the button you are using

- Notifications still appear in the top-right corner. When the button or field you just pressed or focused is under them, they move to the bottom edge, so a failure message no longer hides the button that retries it, such as Restore after a partial failure in Archived threads. This works on phones and on desktop, and with the keyboard as well as the pointer.

## 2026-12-07 — Opening the Mac app during an update no longer cancels it, and linked environments stay in view

- If you open T3.CodeShip on a Mac while its update is still installing, it now says so, closes after a few seconds and opens by itself once the update is in. Before, opening it made macOS cancel the update. Choose **Cancel update and open** to keep using the current version.
- **Settings → Machines & access** shows **Linked environments**, with its switch and links, in the Map view too. Before, they showed only in the List view.
- Messages about linking machines now name the right settings page.

## 2026-12-07 — Safer upstream dependency syncs

- Upstream syncs check for dependency downgrades at each consumer and review held updates before installing them.

## 2026-12-06 — Every implementation start leaves an admission record

- Exempt and repository-less starts now write an admission journal record like every other start, so the journal covers each start.
- `orchestrator_capabilities` lists the newest admission decisions under `capacity.recentAdmissionDecisions`, answering "why is this waiting?".
- A server test fails when a new file starts threads without going through the admission service or being classified.

## 2026-12-06 — Restore several archived threads at once

- On the Archived threads page, tick threads (or **Select all archived threads**) and choose **Restore N** to unarchive them together. Threads that fail to restore stay ticked, and the page tells you how many failed.
- You can reach Archived threads straight from the thread list's filter menu, without the command palette.

## 2026-12-06 — Auto says when the provider it passed over resets

- When Auto picks a provider because its allowance resets sooner, the explanation now also says when the other provider resets. MCP run readbacks carry the same time as `alternativeResetsAt`.

## 2026-12-06 — Auto moves into Favorites in the model picker

- The model picker no longer has a separate **Auto** tab. **Auto** is now the first row under **Favorites**, and typing "Auto" in the search box finds it from any tab.
- When Auto mode is off, the row offers **Turn on in Settings**.

## 2026-12-06 — Checks and reviews stop once their branch is pushed past them

- When a non-default branch's exact push-tracking ref advances past the tip observed when work started to a newer descendant commit, CodeShip cancels pure checks (`vp` build/test/typecheck/check/check:changed, `vitest`, `node --test`, `node scripts/check-changed.ts`, `pnpm test`, `dotnet test`) and reviews still running on the older commit and frees their check slots and reviewers. This works for pushes made from a terminal or another machine (once fetched), including across server restarts, with no new task and no window open.
- Starting the same pure check, or a review of the same part in the same checkout, on a strictly newer descendant commit also cancels the copy still running on the older ancestor (only after the replacement launches). Rerunning on an older or reset commit leaves newer work running.
- Compound commands (such as check-and-land or check-and-push), landings, git pushes/commits, wrapped shell commands, shared/default branches (`main`, `master`, remote `HEAD`), detached checkouts, pre-existing ahead remote tips, and force-pushes or history rewrites that drop the older commit are never auto-cancelled. Each cancelled task's result says which commit replaced it.

## 2026-12-06 — Claude reports awaited background tasks after an earlier follow-up

- A Claude turn that waits for its own background task no longer fails with "Claude did not finish the root segment for the awaited native tasks" when you sent a follow-up message before Claude started waiting. Claude now reports the task's result as usual.

## 2026-12-06 — Codex checks the reasoning effort against what the model offers

- Before sending a Codex turn, the requested reasoning effort is now checked against the efforts the chosen model advertises, so a new effort level works without an app change and one the model does not offer is still refused before the prompt is sent.
- A refused delegated launch no longer advises dropping to the `high` effort for the earlier `max` and `ultra` failure, which is fixed.

## 2026-12-06 — `t3 browser setup` also allows the Codex CLI sandbox

- On Ubuntu 23.10 and later, `sudo t3 browser setup` now also installs an AppArmor profile for the bubblewrap that the npm Codex CLI bundles. Without it, Codex threads in a sandboxed mode could not run shell commands on such hosts (`bwrap: loopback: Failed RTM_NEWADDR`).

## 2026-12-06 — Codex chats recover from a lock CodeShip itself holds

- When a Codex turn cannot start because another CodeShip session still has the conversation open, as after a usage-limit account switch, CodeShip now asks that session to let go and tries once more. Before, the chat stopped with "This conversation is open in another Codex client" until someone sent a new message. The message still appears if the conversation stays locked after that attempt.

## 2026-12-06 — One live task per delegated piece of work

- A chat that delegates work under a `scopeKey` now has at most one live task for it, whichever path delegates it. While a task is still running (or waiting on its own work), delegating its `scopeKey` again hands it back; cancel it first to start over. Once an earlier task ends (including failing on a usage limit), delegating the same work again starts a new task and marks the earlier ones replaced, so no automatic or agent resume runs them again; their resume settles with a notice that the delegating chat started a newer task (including for pre-upgrade superseded tasks).

## 2026-12-06 — Find sidebar destinations in the desktop Go menu

- Open **Go** to jump to any page, including those under **Work** or **Fleet**, even when the sidebar is hidden. Each page appears once, and pages this app can't open, such as Pull requests without a supported forge, are hidden. Choose **Help → Keybindings** to see your shortcuts.

## 2026-12-06 — Extensions show what differs between machines

- The **Skills**, **Plugins**, and **MCP servers** tabs of **Extensions** now have **Differences only (N)**. With several machines it is on by default while something differs, so drift stands out instead of drowning in items every machine has.
- One line says how many identical items are hidden ("Same on all 4 machines"), with **Show identical** to list them again.
- **Plugins** can now **Compare** machines too: a plugin another machine lacks, or has in another version or on/off state, is marked **Not on** or **Differs on**.

## 2026-12-06 — Landing refuses a missing release note at once

- Maintainers: `land` now stops with `release-notes-failed` before it queues for a check slot when the commit lacks its release note fragment or edits `docs/release-notes.md`, instead of finding out after the wait. The ship skill also asks for `vp run knip:check` before landing a change that adds or removes exports. No change to the app.
- Maintainers: `check:changed` now gives each `node --test` step the same per-file time limit as the Vitest step, so a loaded machine running the script tests one at a time no longer kills a landing's script tests at 900 seconds.

## 2026-12-06 — Landing checks guarded to run side by side

- A landing test now proves the under-turn local check and the Windows check both start before either finishes, and that a failed local check cancels the Windows run, so a landing's lease lasts as long as the slower check, not both.

## 2026-12-06 — A landing that conflicts with main says so while it queues

- A change waiting for its turn to land now notices when main moved in a way that conflicts with it and stops at once with the conflicting files, instead of waiting an hour or more for its turn and then failing. The change can be fixed and landed again straight away.

## 2026-12-06 — Landing metrics classify failed attempts

- `node scripts/landing-metrics.ts` now shows, per day, why attempts did not land (code, repeat, infra, Windows, conflict) and whether it was before or after the wait, plus the failure rate of the check under the turn.

## 2026-12-06 — Landing test steps use the full landing budget

- Maintainers: every `check:changed` test step (Vitest, React Compiler and `node --test`) now gets the whole test-step budget a landing passes, before its turn as under it, so a few heavy test files on a loaded machine are no longer cut off at 900 seconds. No change to the app.

## 2026-12-06 — Linux SnapShot cleanup

- KDE and Hyprland SnapShot now clean up the temporary screenshot once when capture feedback finishes and its helper exits.

## 2026-12-06 — Open Machines from either sidebar popover

- Choose **All machines and pairing** from the sidebar’s **Fleet** or machine badge popover to open
  the **Machines** page. Live machine load refreshes while the popover is open.

## 2026-12-06 — Machines only draw attention when something is wrong

- On web and desktop, the sidebar's machine list and the **Machines** page show a healthy machine as one quiet line and say **All N normal**. A bar appears only for a resource or usage limit that is running high, and an offline machine offers **Reconnect**.
- **Fleet** and **Usage** in the sidebar rail now open a summary on click, tap or Enter, so **Reconnect** works without a mouse. Their buttons open the pages.

## 2026-12-06 — Machines as a sortable table

- The **Machines** page now shows one table row per machine: its state, threads working, threads that need you, manual steps, CPU, memory, free disk and the usage limit closest to running out. Select a heading to sort, and **Details** on a row for swap, uptime and links.
- **Machines & access** in the page header opens Settings > Machines & access, which now links back to **Machines**.

## 2026-12-06 — Machine meter severity on mobile

- On iOS and Android, Machines shows Warning or Critical next to high resource readings. Screen readers announce the severity and percentage together.

## 2026-12-06 — Monitoring opens without an empty band above the filters

- Monitoring no longer keeps a blank strip above the filters for notes that are not there. The counts of chats still being analyzed, or that could not be analyzed, now sit at the end of the filter row. Where they fit beside the filters, the overview stays still when they appear; on a narrow window they wrap below the filters.

## 2026-12-06 — Blocking system items now show in Needs you

- An expired provider sign-in, an MCP server that needs sign-in, an account on a usage hold and open Manual steps now appear in a **System items** group at the bottom of **Needs you**, below the approvals. It shows three rows, **and N more** lists the rest in place, and **Sign in** or **Try again** resolves a row in place. Two or more of one kind offer one action for all, except API-credit checks, which can bill and always need their own click.
- The **Problems** icon is gone from the side rail. Pull request checks and failed scheduled runs no longer appear there; the Manual steps page, its shortcut and its command palette entries still work.

## 2026-12-06 — Settings survive downgrades

- Editing settings preserves fields saved by a newer version so they are still available when you upgrade again.

## 2026-12-06 — One Projects page for project administration

- **Projects** now shows each project as one compact row with its needs-you, working and finished counts. Select the arrow on a row to see its thread previews.
- **Defaults** in the page header opens the settings for every project (where new projects start, host-folder clones, conversation import). **Project settings** in a row's menu opens that project's sheet.
- **Settings → Projects** is gone on web and desktop. Old links and settings search results open the Projects page with the right sheet, and `/projects?project=<id>` opens that project's settings.

## 2026-12-06 — Windows suite no longer fails on a stale provider status list

- The provider status guard test no longer hard-codes the list of renderers, so removing or adding one no longer fails the full Windows suite. It still fails when any renderer reads a raw provider status.

## 2026-12-06 — Pull requests open on what needs action

- The Pull requests page opens on a **Needs action** view (failing checks, conflicts, changes requested, ready to merge), with **Reviewing** and **All** beside it and a count on each.
- Active filters show as chips you can remove with one press.
- An open pull request's header leads with one action for its state, such as **Fix checks in a thread**.

## 2026-12-06 — A benchmark of what each code review route finds

- A new maintainer benchmark measures how many planted and previously shipped bugs the Claude, Codex, cheap-pair and combined review routes find, with confidence intervals, noise and the bugs both primary reviewers miss.
- It runs weekly on included subscription usage only and publishes its latest summary for review routing.

## 2026-12-06 — Scheduled tasks open in a side sheet

- Opening, creating, duplicating or moving a scheduled task now happens in a side sheet next to the table, with its own link, so Back closes it and the link reopens it. Webhook deliveries open in the same sheet.
- Saving, deleting or moving a task that someone changed since you opened it no longer overwrites their change: CodeShip keeps the newer version and offers **Load latest version**. This applies on web, desktop, mobile and to agents that edit schedules.
- A move copies the task to the new machine before removing it from the old one, and takes the copy back if the original changed meanwhile.

## 2026-12-06 — Find failing scheduled tasks sooner

- Scheduled tasks that need attention move up the list. Select **Failing (N)** to see only tasks with a failed last run in your current scope.
- Task rows show the share of recorded occurrences that failed in the last seven days when the machine provides run counts.

## 2026-12-06 — Scheduled tasks as one table

- The **Scheduled tasks** page on web and desktop now lists every task from every machine in one table, with no machine to switch to. Failing tasks come first, and a shared task is one row with a badge for each machine.
- Each row has **Run now**, **Pause** or **Resume**, and **Run history** buttons that name the task; the rest stays in its **Actions** menu. At narrow widths the table scrolls inside its own frame.

## 2026-12-06 — Memory caps for each agent and command on Linux

- On Linux, each agent session and each `t3_command_run` command now has its own memory cap, so one runaway process can no longer take the whole machine.
- An agent that goes over its cap stops with a "memory cap exceeded" error that names the cap and its peak, instead of a bare kill. A command reports the same in its result.
- The agents slice no longer throttles every agent on reclaimable cache (`MemoryHigh` is off).

## 2026-12-06 — Section titles and key figures look the same across pages

- Usage, Monitoring and Manual steps now share one section title: semibold, with a rule above it and an optional note beneath. Section titles no longer blend into the text around them.
- The key figures on Usage and Monitoring share one layout, with larger values.
- Manual steps uses the same page width and spacing as the other pages.
- The unselected options of segmented switches, such as the period switch on Monitoring, are darker so they stay readable, no longer look selected when hovered, and the selected option stays marked in forced-colors mode.
- Each sign-in on Manual steps has one keyboard stop, its Sign in button, instead of a button inside a button. Clicking the row still works.

## 2026-12-06 — Settling counts checks run through pnpm exec or npx

- A test or check started with `pnpm exec`, `npx` or a similar package runner now counts as verification. Before, the settle gate skipped such a passing run and refused the chat over an older failed one.

## 2026-12-06 — Branch names and titles skip accounts that are out of usage

- Generated branch names, thread titles, commit messages and other background text now skip an account a chat has already found out of usage, instead of sending to it first.
- When the provider refuses one of these calls because the account is out of usage, it moves to another account with usage left, and later calls skip the refused account until its limit is expected to reset. A limit on one model family, such as Opus, holds only that family, and a short rate limit does not take the account out of rotation.

## 2026-12-06 — Open artifacts from thread details

- On web and desktop, turn on **Artifacts** in the thread details card to open pages published in that thread. They remain listed when newer pages from other threads fill the gallery. You can retry if the list fails to load.
- The **Artifacts** gallery groups pages by thread and starts with the most recent publications. Threads with matching titles have distinct headings, and links to older pages still offer a way to open the requested artifact.

## 2026-12-06 — Usage Limits fits narrow windows

- **Usage → Limits** shows **All accounts** for providers with multiple accounts. Open **Account shares** to read each contribution to the stacked bar. Narrow windows show account cards with tappable quota details and reset controls. Resize during a reset to keep following its progress and result.
- **Claude API credits** appears in **Cost** and **Tokens**.

## 2026-12-06 — Usage limits as one table per provider

- **Usage → Limits** on web and desktop now shows one table per provider, with a row for each account and a column for each limit window. The account closest to running out comes first.
- Each account's reset credits appear once, in their own column with **Use reset**.

## 2026-12-06 — More reliable Windows tests

- The quota guard accepts new renderers that use the shared thresholds and still detects local thresholds. Workspace preview tests load the panel during setup so a developer-server module fetch cannot interrupt the test body.

## 2026-12-06 — Branch checks pass on Windows without Developer Mode

- The migrate-dev-db, agent session scanner and Scratch folder tests no longer need permission to create file symlinks. On a Windows machine without Developer Mode or admin rights, `check:changed` no longer fails them with EPERM: they link folders with junctions, and the one case that needs a real file symlink is reported as skipped.

## 2026-12-05 — Machine resource warnings are easier to spot

- On web and desktop, machine resource meters show distinct icons for warning and critical readings and announce the severity to screen readers.
- Usage account initials use a high-contrast palette across all account colours.

## 2026-12-05 — Implementation admission decisions are kept long enough to compare

- Each server now writes one dated line per implementation admission decision to `repo-admission-decisions.ndjson` in its logs directory, with the free memory and check slots at that moment, and keeps about a month of them at the usual rate, or about eleven days at three times that rate. Before, a busy server dropped the shadow decisions within days, before the seven-day comparison could read them.
- Maintainers read this file instead of the `repo.admission.decision` entries in the server log. Admission itself behaves as before.

## 2026-12-05 — Implementation admission rollout checks

- The rollout runbook uses a 24-hour shadow smoke check after installation and a replay of the preceding week before enforcement.

## 2026-12-05 — Smaller agent instructions for this repository

- AGENTS.md is 30% smaller, so every agent session in this repository starts with less context; the surface checklist, the dangers list and the verification rules are unchanged.
- The agent context budget now also measures AGENTS.md, so it cannot grow unnoticed.

## 2026-12-05 — Antigravity setup no longer offers an install a custom executable refuses

- An Antigravity instance that runs a custom executable no longer shows Install, Update, Retry or Remove downloaded runtime in its setup, which always failed with "This instance uses a custom executable". Setup now says to clear the binary path to let T3.CodeShip install and update Antigravity.

## 2026-12-05 — Antigravity sign-ins save again on runtime 1.5.25

- Signing in to Antigravity no longer fails with "Could not save the Antigravity sign-in". Runtime 1.5.25 keeps every Google sign-in in `antigravity-oauth-token` instead of `acp_token.json` or `acp_business_token.json`, and T3 now accepts both, so the subscription usage panel reads it too.
- Accounts signed in before the runtime update must sign in again once in Settings, because runtime 1.5.25 no longer reads the old token file.
- Auto routing confirms which Google account a runtime 1.5.25 sign-in belongs to again, using the access token the runtime refreshes, so those accounts take part in quota-aware routing.

## 2026-12-05 — Antigravity limits are back in Usage → Limits

- Usage → Limits shows the Gemini and Claude/GPT allowances of Antigravity Google sign-ins again. Antigravity 1.5.25 dropped the `/usage` command, so they are now read with `agy usage`, which needs Antigravity 1.5.22 or newer.
- An Antigravity account whose limits cannot be read now shows why in Usage → Limits instead of disappearing. Business (Gemini Enterprise) sign-ins show a notice until `agy usage` reads them.
- Antigravity quota errors that arrive as JSON keep their reset time and the model they refused.

## 2026-12-05 — Landing report can include approval waits

- Maintainers: `node scripts/landing-metrics.ts --approvals <statev2.sqlite copy>` adds the per-client approval counts and waiting minutes to the landing report.

## 2026-12-05 — Auto threads leave a provider that can't run

- An Auto thread whose provider has no account that can run (signed out, disabled or unavailable) now continues on another provider on its next message, with a note in the thread, instead of refusing every message.

## 2026-12-05 — Maintenance: reliable checkpoint cleanup checks

- Maintainers: the storage cleanup test checks that deleted chats lose their checkpoint refs even when unrelated history fills more than a megabyte of Git output.

## 2026-12-05 — A refused Claude subscription fails over

- When Claude refuses an account (for example, a payment past due), the account is now held for an hour and work moves to another account, instead of failing on it again and again.

## 2026-12-05 — Codex conversations continue after switching accounts

- When a Codex conversation moves to another account, after a usage limit or by your choice, the previous account's process now lets go of it. Before, the next turn could fail with "This conversation is open in another Codex client" although no other client had it open.

## 2026-12-05 — Codex max and ultra reasoning efforts no longer fail before sending

- Starting a Codex turn with the `max` or `ultra` reasoning effort failed with "model does not support reasoningEffort=ultra" even though the model offers it. Both are now accepted.

## 2026-12-05 — Command output reads like a terminal cell

- An expanded command keeps its command, receipt and a copy button in a header that stays in view while you scroll its output.
- A height button steps the output through five lines, a panel and most of the window; each thread remembers the choice.
- While a command runs and you have scrolled up, "Jump to latest" brings you back to the newest output.
- Find in output steps through matches, and the warning button shows only error lines.
- File paths and `file:line` locations in a finished command's output open in the file panel, and web links open in the browser.
- A finished command's long output keeps its first lines as well as its last, and says how many lines between them were left out.
- The command running now shows its last five lines under its collapsed row, in a space that does not jump as output arrives.

## 2026-12-05 — Reap finished command processes

- CodeShip stops remaining subprocesses when a POSIX command exits and its process group still has a verified holder.

## 2026-12-05 — A refused delegate launch comes back at once with its known cause

- `delegate_task` now waits up to 5 seconds for the child's session to open. When the provider refuses an option such as a reasoning effort, the caller gets an `option_unsupported` refusal naming the option and value, with the options the launch used, instead of a task id that fails later.
- A refusal that an open work item already tracks says so (item, times seen, and a hint that expires).

## 2026-12-05 — Delegated tasks keep unlanded work in view

- A delegated task no longer settles by itself while its worktree has unmerged work, including when its parent chat is already settled or runs on another machine.
- A chat whose message is waiting for a repository slot or for an update to finish no longer settles automatically and drops that message.

## 2026-12-05 — A landing checks desktop packaging once

- The unsigned desktop packaging check no longer starts a second run for the temporary branches a landing pushes.

## 2026-12-05 — Desktop packaging is checked before main

- A change to desktop packaging now builds the unsigned Linux and Windows apps and verifies them against the staged build before it lands, so a packaging mistake no longer first shows up as a failed release (AB#8483).
- Maintainers: a release or preview build without fork Codex metadata no longer fails its Linux command-line archive smoke test on a missing flag.

## 2026-12-05 — Failed calls say why they failed

- A failed command or tool call shows its first error line under the collapsed row, on web, desktop and mobile. Screen readers announce it.
- Failed calls stay visible: a folded turn, a group of tool calls and a retried attempt no longer hide them.
- Press `F8` and `Shift+F8`, or use the command palette's "Jump to next failed call" and "Jump to previous failed call", to move to the next or previous failed call; the first press picks a failed call already on screen. Press `Enter` to open its output.
- Failed and usage-limited threads in Needs you show the first line of their error.

## 2026-12-05 — Steadier test runs

- The code highlighting test no longer fails on a slow test machine.

## 2026-12-05 — Reviewer schedules can start with a full landing buffer

- A schedule marked to drain existing work can pass the repository landing gate with a full buffer or red main. Machine seats and live memory still gate its start. Older peers keep their local setting when the schedule is shared.

## 2026-12-05 — Landing does not repeat a check it already passed

- Maintainers: a landing that starts again on the same code against the same `main`, after a Windows rejection, a lost turn or a refused push, now skips the `check:changed` it already passed instead of running it again. No change to the app.

## 2026-12-05 — Landing changes conflict less and catch unformatted files early

- Maintainers: `land` now stops with `format-failed` before it queues when a file the branch changes is not formatted, which a conflict resolved by hand often leaves. The landing docs and tests are split into smaller pieces so two landing changes collide less often. No change to the app.

## 2026-12-05 — Reviewers on linked machines drain a full landing buffer

- Under implementation admission enforcement, review feedback sent from a reviewer on a linked machine now passes a full landing buffer like a local reviewer's, whether it starts at once or waits held; an ordinary chat on a linked machine still waits.

## 2026-12-05 — Monitoring puts weak points and their chats first

- The web Monitoring page now shows the totals, then Weak points beside the Chats list on wide windows, so choosing a weak point shows the chats it hit without scrolling. Where the time goes, Steps, Daily trend and Breakdowns start closed and remember being opened.
- Clear filters now appears when only a weak point filters the list, and the period and filters stay in place when you go to a chat and come back.

## 2026-12-05 — The side rail keeps six places, grouped pages hold the rest

- The rail now shows Threads, Projects, Work, Fleet, Usage and Settings. Work holds tabs for Manual steps, Pull requests, Scheduled tasks, Artifacts, Extensions and (on desktop) ThreadPage; Fleet holds Monitoring and Machines. The tabs sit in each page's header, and every page is still in the command palette, at its old link and behind its keybinding.
- Chosen from a week of click counts: Threads, Usage, Settings and Monitoring were used most; Pull requests, Scheduled tasks, Artifacts and Machines had no clicks.

## 2026-12-05 — Idle worktree chats are parked so they stop holding repository slots

- A chat with its own worktree that is still open after 12 idle hours (configurable under Settings → Threads → Auto-settle) is settled as parked, so the next run can start. Its branch's latest commit is recorded in the repository, and its folder, uncommitted files and staged changes stay as they are.
- A failing tracker handoff command, a commit that cannot be recorded, or a wake while parking leave the chat open and log the reason.
- Typing in a terminal, starting work, switching branches, restoring a checkpoint or unarchiving a chat in that folder while it is being parked leaves the chat open. A parked chat keeps its idle terminals.
- Storage cleanup keeps the worktree of a chat you un-settled until that chat runs again.

## 2026-12-05 — A linked machine that refuses its link now shows as needing a new link

- When a linked environment answers 401 (for example after it revoked the link or restarted its sessions), the link is listed as failing with "Link it again with a new pairing code" instead of reachable, and linking that machine again from the link card or `t3_environment_link` starts pairing without unlinking it first.
- The linked machine now logs why it rejected a link's session token (revoked, unknown or bad signature, with the session id only).

## 2026-12-05 — The checkout recovery test no longer fails on a busy machine

- A test of checkout recovery now waits for the recreated checkout's background index refresh before it runs Git there. Nothing changes in the app.

## 2026-12-05 — Delegates their parent moved past are not resumed

- A chat another chat on this machine delegated that hit a usage limit, lost its connection or failed over is no longer resumed automatically once the chat that delegated it has its result or cancelled it. It settles with a notice instead of redoing work its parent may already have replaced, and other agents, here or on a linked machine, can no longer resume it either: their resume settles it with the same notice, and the agent is told it did not run. Once a chat delegated from another machine is settled here, only the chat that delegated it can resume it. Restarts the parent still waits for, and anything a person sends, are unchanged.

## 2026-12-05 — Reviews skip changes that were already reviewed

- A delegated review of a change that is unchanged, or only rebased over files it does not touch or import, starts no new reviewer and no new round.
- A later review round is told to look only at what changed since the reviewed commit.

## 2026-12-05 — Review records

- A completed `role: "review"` task run in its own worktree now leaves a record the server writes itself: the commit the reviewer's checkout was verified to be at, its base, tree and branch, the reviewer's model, and the verdict the reviewer submitted with `t3_submit_output`. The new `t3_review_records` tool lists them by branch or commit, so an approval no longer lives only in chat text. Only a review finished in the reviewer's first turn is recorded: one that was woken, resumed or sent another message has to be asked again.
- A review run in its own worktree in the same environment is no longer refused as `review_unchanged` or narrowed to the delta since an earlier round: it reads the whole change.

## 2026-12-05 — Enforced machine budgets keep review and rework moving

- Under implementation admission enforcement, urgent and person-requested starts hold their machine seats while starting, so another start cannot take them.
- A full landing buffer is passed only by messages from review threads or drain schedules, not by any message to a chat with an open pull request, and rework still needs a free machine seat.
- A waiting message that the buffer or seat limit refuses no longer holds back review feedback or messages that need no new seat behind it.

## 2026-12-05 — Scheduled Auto runs start on an account with usage left

- A scheduled task set to Auto account switching now picks its account before the first prompt, as a new thread does. It no longer sends that prompt to its saved account when that account is already out of usage and another account has room.

## 2026-12-05 — A busy Windows PC no longer freezes the server while its memory is read back from disk

- On Windows, the server now asks the system to keep up to 1 GB of its memory resident (a thirty-second of the machine's memory on smaller machines). Under memory pressure Windows trimmed that memory and the server stopped answering for several seconds while reading it back.
- The processes the server starts are not affected.

## 2026-12-05 — Worktree setup recovers from a reused process id

- Setting up a worktree again after an interrupted setup no longer reports "Another worktree setup is running" when an unrelated program has since taken the old process id.

## 2026-12-05 — Keep thread tool definitions stable across updates

- Existing threads keep their MCP tool definitions, order and initially listed tools across server updates, preserving that part of the model's prompt cache.
- If the stored tool list cannot be read, the server returns a retryable error rather than a list the thread never saw.
- Earlier releases did not save the list each thread saw, so a thread that is already running when this update installs gets its list frozen at its next request. It also has to search again for tools it had loaded on demand.

## 2026-12-05 — The weekly UI feedback triage has a backup machine

- The fork's weekly UI feedback triage now runs on Zoro-PC with MacBook-Pro-Andrii as its backup, instead of on the MacBook alone.
- A run reads both desktop apps' UI feedback exports: its own from disk and the other machine's through Linked environments, and names any it could not read.

## 2026-12-05 — The weekly upstream sync files its follow-ups as work items

- Maintainers: when the weekly sync from T3 Code is held or leaves a problem behind, it now files a work item in the CodeShip Azure DevOps project, which is started like any other, instead of a ThreadPage thread that nothing picked up. No change to the app.

## 2026-12-05 — Windows worktree inspections account for startup

- Healthy Windows worktrees can be released when PowerShell starts slowly under system load.

## 2026-12-05 — Pending worktree releases show why they are held

- Run `t3 thread release-queue` to see pending worktree releases and their last known hold reasons. Storage Settings and `t3 doctor` show how many requests are pending or stale and how long the oldest has waited. A request is stale after 24 hours.
- If Git has already removed a checkout and its commit remains reachable from the approved refs, CodeShip preserves the release receipt for the next time the thread opens.

## 2026-12-05 — Worktree release withdrawal preserves newer requests

- CodeShip withdraws approvals superseded by a finished run and preserves their backups. If another release request arrives during withdrawal, cleanup keeps the newer request available for inspection.

## 2026-12-04 — Agent-context budget catches repeated text

- The agent-context budget test now fails when one description sentence is copied onto more than a few tools, and the pre-commit hook runs it when MCP contract or `mcp/` files are staged.

## 2026-12-04 — Antigravity setup offers the update an outdated runtime needs

- When the managed Antigravity runtime predates the Antigravity CLI, Antigravity setup now lists it as installed and offers to update or reinstall it, as its message asks, instead of showing "Not installed" with **Retry installation**.
- That message now names T3.CodeShip instead of T3 Code.

## 2026-12-04 — Approval answers record which client gave them

- Maintainers: each answered approval or question now records whether the phone, desktop or web client answered it, and whether no desktop or web client was in use. `node scripts/approval-metrics.ts <statev2.sqlite copy>` summarizes answers, waiting minutes and unanswered requests per client.

## 2026-12-04 — Finished threads settle after a few idle hours

- A finished thread in a worktree now settles on its own after 3 idle hours once its work is on the default branch (by commit or by content, so rebased and squash-merged work counts) or it has no changes. Threads with uncommitted or unlanded work stay, and no pull request is opened for them.
- Change or turn off the hours under Settings, Threads, "Auto-settle finished threads whose work landed". The older "days of inactivity" rule is unchanged.

## 2026-12-04 — Steadier Windows checks for task-folder rewinds

- Maintenance: the task-folder rewind tests no longer fail on slow Windows runners when a checkpoint baseline takes longer than its five-second limit. The limit in the app is unchanged.

## 2026-12-04 — Reused request ids are refused

- Reusing a `clientRequestId` for a different command, task, launch or message now fails with a `clientRequestId-reused` error instead of returning the earlier request's result. An identical resend still returns the first one.

## 2026-12-04 — Command receipts show CPU use

- A command receipt now records the CPU seconds its systemd scope used, so a command that kept burning cores after its run ended shows up (Linux with systemd).

## 2026-12-04 — Cursor status no longer waits on usage

- Cursor's status now appears right away when Cursor's usage server is slow; usage limits fill in when it answers.

## 2026-12-04 — Delegated tasks no longer inherit the coordinator's top effort

- A task delegated without an effort now runs at its role's effort (low for research and tests, medium for implementation, design and general work, high for reviews) instead of the coordinator's, which was often the highest. An effort named in the task's target, a role or Auto setting, or Auto itself is kept as chosen.

## 2026-12-04 — Saved machines reconnect when a signed-in desktop's T3 Connect sign-in loads late

- A signed-in desktop whose T3 Connect sign-in failed to load now retries it when a machine tries to connect, so saved machines come back without reloading the window.
- A stuck sign-in step no longer blocks later ones forever; it times out after 30 seconds and retries.

## 2026-12-04 — Fleet landing wait pools exact counts

- Repository cap tuning now decides from counts of landing-turn waits per threshold (2, 10, 30 and 60 minutes) that linked machines add together, instead of a median of each machine's median. A fast machine and a slow one no longer hide each other's long waits.
- `capacity.landingWaitForTurnByRepo` in `orchestrator_capabilities` reports those counts in place of `p50Ms`.

## 2026-12-04 — Fleet pauses reach machines that were offline

- A fleet-wide scheduled-task pause is now saved per machine, so a machine that was offline when it was requested receives it on reconnect, before any of its schedules launch.
- The pause covers local-only scheduled tasks, leaves exempt machines untouched, and reports each machine as pending or verified; a machine counts as verified only after it reports that none of its scheduled tasks are on.
- Resuming turns back on only the tasks the pause turned off.

## 2026-12-04 — Landing records name the tests a Windows check failed

- A landing that the Windows check rejects now records which tests failed, not only the shard, so a repeated Windows failure can be traced to its test.

## 2026-12-04 — macOS release fallback reuses the prepared Codex package

- When GitHub gives the macOS release no runner on its first image and the build switches to the other, it now reuses the prepared Codex metadata package instead of needing a second macOS runner to rebuild it.

## 2026-12-04 — Faster macOS release recovery

- Retry macOS signing or verification with the existing build artifacts after a hosted runner miss, without waiting for GitHub's scheduled retry.

## 2026-12-04 — macOS release packaging

- macOS release builds select an SDK that supports Apple Speech on both hosted runner images.

## 2026-12-04 — Resume macOS release jobs after a runner shortage

- When signing or verification cannot get a hosted macOS runner, release recovery can reuse the completed build on its next attempt.

## 2026-12-04 — Mobile share of the landing gate

- Maintainers can run `node scripts/mobile-share-replay.ts` to see which share of recent landings pulls the mobile package into `check:changed`, and which change triggers it.

## 2026-12-04 — Quiet chats stop polling

- A chat whose last two agent-started turns changed nothing (no edit, no command, only status reads) no longer starts another turn from a timer wake. It waits for a finished task, a pull request change or a message.

## 2026-12-04 — Worktree release ignores a zero-filled commit message

- A worktree whose `COMMIT_EDITMSG` a power cut left filled with NUL bytes, or holding only whitespace, no longer holds its release as an unpreserved commit message. A file with real text still does.

## 2026-12-04 — One check worker budget per machine

- `check:changed` now draws its worker slots from one budget per machine and user, so checks in two clones or repositories at once no longer run twice the safe worker count. Landing priority and crash release are unchanged. `CHECK_CHANGED_BUDGET_DIR` overrides where the budget lives.

## 2026-12-04 — Parallel tool calls no longer trip the loop guard

- Antigravity, Codex and other ACP agents that issue several tool calls in one step no longer abort a run when those calls fail together; they count as one attempt, as they already did for Claude. Three consecutive failing steps still stop the run.

## 2026-12-04 — Phone compatibility test

- A new test replays what the released phone app sends (pairing, reconnecting, alerts, approve, deny and sending a message) against the current server and contracts, so a server change can no longer silently break remote approvals.

## 2026-12-04 — Stable codes for generic turn failures

- Generic provider failures ("could not start this turn", "event stream closed", "session could not be opened", "conversation could not be resumed") and uncertain context handoffs now carry a stable failure code, so tools such as Chat Doctor no longer depend on the wording.

## 2026-12-04 — Remote delegation settle tests

- Fix the remote delegation test fixture so settle and stop cases no longer hang for 120 seconds on Windows and Linux.

## 2026-12-04 — Forked scope closes name who waits for them

- Maintainers: a source check now fails when a `Scope.close` sits inside a forked fiber without a `scope-close-awaited:` comment naming who waits for it. The live stream budget carries a test that its owner's close waits for a failure-triggered source close.

## 2026-12-04 — App version in the settings sidebar

- On wider screens, the settings sidebar shows the current app version. Select it to open the Version row in Maintenance & about.

## 2026-12-04 — Cleanup keeps local submodule Git data

- Automatic worktree cleanup now keeps a checkout whose populated submodule holds local-only Git data, such as exclude rules, extra configuration or hooks, instead of force-removing it.

## 2026-12-04 — Usage-limit resumes back off

- A thread that hits a usage limit again right after an automatic resume now waits longer past the reset each time, with jitter and a 30 minute cap, instead of retrying on the reset.

## 2026-12-04 — Faster Windows cleanup fixture check

- The Windows landing gate checks the cleanup fixture’s ignored directories directly, avoiding an extra full checkout scan before release verification.

## 2026-12-04 — Windows process host compile retries

- The Windows process host build repeats a compiler run that fails without output instead of failing the launch (AB#10072).

## 2026-12-04 — Windows command recovery ignores clock changes

- After a restart, a Windows command whose pid file has no recorded creation time is no longer judged by wall-clock times, so setting the clock back can no longer mark it lost. Commands recorded with a creation time were already matched by it.

## 2026-12-03 — ACP model switch replay

- The Windows landing check now drives the ACP model switch replay through the shared scenario runner, which advances the test clock and waits for each turn before dispatching the next command.

## 2026-12-03 — ACP workspace permissions on Windows

- Check both path resolution orders when a Windows ACP edit includes a parent directory segment. Auto-approval requires both destinations to stay within the authorized folders.

## 2026-12-03 — Contributor notes on Windows checks and worktree release

- The development guide now says how to run `check:changed` from Windows bash and how to avoid CRLF in scripted edits.
- The ship skill now says to release a worktree before retiring its branch and to use `git --no-optional-locks` in it.

## 2026-12-03 — Auto brief keeps a stable prefix

- Auto's coordination brief now opens with fixed rules and puts the provider roster, reviewers and Settings primary in a footer, so a provider's prompt cache keeps the unchanged part when quota state changes.

## 2026-12-03 — Auto brief no longer lists two models under one name

- Auto's coordinator brief now lists each native model once: when two Claude models share an alias (such as Fable 5.1 and 5.2 under "fable"), only the first is listed, so the coordinator can no longer pick the wrong one.
- Maintainers: a roster check in the provider tests fails when a current catalog model has no launch alias or shares one with another.

## 2026-12-03 — The server logs why each client connection ended

- The server now writes `client-connections.ndjson` beside its trace file. Each client disconnect is recorded with its close code, socket error or expired or revoked session and how long it was connected, as is every request that took more than 3 seconds, timed until its reply was sent.
- Together with `event-loop-stalls.ndjson`, this tells a client crash or dropped network apart from a server stall.

## 2026-12-03 — Automatic updates reboot Linux servers that need it

- On a Linux server running T3.CodeShip as its background service, the automatic update reboots the machine when the operating system asks for a reboot, once chats have finished, and the machine comes back on the new release with its chats resuming.
- With no release to install, the nightly update time still drains and reboots a machine that needs it, so kernel fixes do not wait for a release. That reboot never stops a running chat, and it waits for a successful release check.
- Machines without the reboot helper (`/usr/local/sbin/agent-reboot-if-required`) keep restarting only T3.CodeShip.

## 2026-12-03 — macOS release runner recovery

- Fork macOS releases carry runner fallback across tags and report when GitHub could not assign a runner.

## 2026-12-03 — Finished helpers settle again

- A parent settling a finished delegated helper is no longer refused by the settle gate, which only checks a thread settling itself.

## 2026-12-03 — Idle agent sessions keep open approvals and free their helper processes

- An idle agent session keeps running while an approval or question waits for your answer, for about 4 hours past its idle timeout, so a later answer still reaches the agent.
- Idle Antigravity sessions now stop the helper processes they started as well as the main agent process, so idle threads free their memory.

## 2026-12-03 — Chromium setup for changed-file checks

- The changed-file gate now installs the Chromium builds required by the selected server and web browser tests.

## 2026-12-03 — Reliable Kiro fork checks

- The Windows check closes the source Kiro session before replaying the fork. ACP replay tests now report unmatched protocol frames after shutdown.

## 2026-12-03 — Landing conflicts name their files

- A landing that stops on a rebase conflict now lists the conflicting files in its error and result line, so the conflict can be resolved without rebasing again to find them.

## 2026-12-03 — Landing overlap warnings and conflict metrics

- Remote landings now show overlapping branches on the submitting machine before staging work.
- The local landing metrics report ranks files involved in rebase conflicts so maintainers can find recurring overlap.

## 2026-12-03 — Free local check slots after Windows landing failures

- When Windows rejects a landing, CodeShip stops the local check and frees its checkout slot and any landing turn it holds. Later landings can recover a checkout interrupted during setup.

## 2026-12-03 — Clearer landing failures and reliable checkpoint restores

- Landing diagnostics retain the failing test file and case for selected Vitest and Node.js tests.
- Rewinding a checkpoint after storage cleanup no longer races the background Git index refresh when recreating its worktrees.

## 2026-12-03 — Landing stops on a conflict while it waits

- A landing queued for a checkout slot now rebases onto a main that moves during the wait, so a conflict ends it at once instead of after up to an hour.

## 2026-12-03 — Machine implementation budgets in shadow mode

- Servers report how many implementation seats local memory and CPU support. Operators can override the limit, including setting it to zero.
- Admission logs compare the current cap with local seat availability and the repository's landing buffer before operators enable enforcement.

## 2026-12-03 — Machine check slots

- Capacity now reflects the landing checkout limit and accounts for checks started over SSH. Peer placement skips hosts with insufficient or unknown available memory.
- Managed machines use their declared check slots and test worker limits. On Linux and macOS, eligible checks also run at the declared lower CPU priority.

## 2026-12-03 — macOS release recovery

- Retry macOS releases when GitHub cannot assign a build runner, with a second hosted ARM64 image available.
- Flag three consecutive failed macOS release versions in the release retry workflow.

## 2026-12-03 — Codex sessions on a shared ChatGPT sign-in keep working past their first token

- A Codex session signed in through the shared ChatGPT account now fetches its renewed token while it runs. Before, once the first token expired, every turn in that session failed at start with "400 Bad Request" until Codex was restarted, and Auto and delegated tasks kept sending work to it.

## 2026-12-03 — Signed desktop launch verification

- Restore signed desktop release verification with the Node inspector disabled in packaged apps.

## 2026-12-03 — Landed work frees repository slots

- Idle worktrees with landed work release their implementation slots. Active turns, running commands and unlanded work keep their slots.
- A repository capacity refusal lists the threads holding slots and why they count, including details reported by linked machines.
- Existing idle worktrees with unlanded changes count toward capacity. Land the work or settle or archive the thread when the remaining work is no longer needed.

## 2026-12-03 — Repository capacity replay

- Added a read-only report that collapses scheduled capacity retries, counts evidence-backed causes and unknowns, and measures how often landings rechecked under the turn.

## 2026-12-03 — Scheduled tasks keep their model across accounts

- A scheduled task set to switch accounts automatically now runs the model it names on the account with the most allowance left for its reset, instead of Auto's own model.
- Accounts are ranked by remaining allowance per hour until their weekly reset.

## 2026-12-03 — Windows port-scan process lookup

- Port discovery looks up Windows process names from the environment the server was started with.

## 2026-12-03 — Windows server test fixes

- Windows-only fixture assumptions in the provider, workflow and theme server tests no longer fail the Windows suite.

## 2026-12-03 — Windows usage snapshots

- Saved usage snapshots publish on Windows even when a test or caller names another host platform.

## 2026-12-03 — Clean service stops

- Stopping the Linux service no longer cuts the server's shutdown short: the launcher chain now waits up to 60 s for the server and the unit allows 90 s.
- Finished commands no longer leave their systemd scope running when a background process outlives them.

## 2026-12-03 — Settling needs proof

- An agent's request to settle a chat is now refused, with the reasons, while its worktree has unmerged work, the unmerged-work check failed, or the newest check or test run through `t3_command_run` did not pass.

## 2026-12-03 — Theme publishing keeps a folder that appears at the theme path on Windows

- `t3 theme set` no longer moves a folder that appears at the destination just before publishing into a backup file on Windows. The folder is restored and the command reports that the destination is a directory.

## 2026-12-03 — Balance Windows landing tests by duration

- Assign the slowest measured Windows test files to separate runners so several long Git and worktree suites do not hold up the same shard.

## 2026-12-03 — Windows device tool cleanup waits out busy files

- On Windows, cleaning up old device tool installs now waits when another program briefly holds the cleanup lock, instead of failing.
- If the cleanup lock cannot be read until cleanup gives up, the error now says why.

## 2026-12-03 — Windows landing reliability

- Added regression coverage for Windows HTML previews reloading when a stylesheet or script changes.
- Windows landing checks use native paths and shell fixtures, wait for the work they assert on, and retry temporary worktree removal when another process briefly holds a file lock.

## 2026-12-03 — Parallel Windows landing checks

- Windows landing checks distribute selected Vitest files across eight runners and stop sibling jobs on failure.
- Landing records identify failing Windows steps, worker startup retries and tracked Cursor cleanup failures.

## 2026-12-03 — Quoted worktree layout tests on Windows

- Added regression coverage for quoted Windows worktree layout commands and redirects.

## 2026-12-03 — Windows relay and worktree test coverage

- Verify relay client ledger behavior on Windows and make Git worktree test fixtures tolerate transient Windows file locks.

## 2026-12-03 — Windows server launcher and provider test fixes

- The server's external-launcher, uninstall, service-launcher, user-manager OOM, Claude executable and Kiro provider tests no longer fail on Windows. Tests that need a POSIX shell script, a systemd unit or a macOS bundle now skip there, and the Windows uninstall shim and PowerShell reveal checks run on every host.

## 2026-12-03 — Background service waits for a slow Windows start-time check

- On Windows, the background service no longer treats the T3 home as still taken when PowerShell is slow to report whether an older server's process ID now belongs to another program. It now waits as long as server startup does for that check.

## 2026-12-03 — Windows test fixes for shared code

- Very deeply nested quotes and lists in an exported thread are now shown as source immediately instead of after a multi-second parse.
- Windows test runs no longer fail on a locked cache cleanup.

## 2026-12-03 — Windows test fixtures

- Run provider shim, desktop WSL configuration, and mobile clone permission checks with fixtures that work on Windows.

## 2026-12-03 — Windows process and provider test fixes

- Process launcher tests no longer fail on Windows when a stopped process resets its connection, or when Windows ends a helper process together with the process that started it.
- Provider registry tests no longer miss a status update that arrives before they start listening, which made them time out on slower machines.

## 2026-12-03 — Windows test fixes for SSH and scripts

- Windows test runs no longer fail on the SSH remote Node detection and archive reuse tests, which need a POSIX shell, on path separators in license notices and the dev runner, or on the build-record workflow test.

## 2026-12-03 — Windows suite portability

- Release the SQLite writer before reporting an invalid database so Windows can remove or replace the file.
- Use portable fixtures for boot services, runtime downloads, worktree storage, and checkout tests on Windows.

## 2026-12-03 — Windows test suite fixes

- Desktop preview session, backend configuration and CLI launcher tests no longer fail on Windows for path-separator or POSIX-only reasons.
- Tests that drive POSIX remote-host shell scripts through Git Bash are skipped on Windows, where they cannot represent a remote host.

## 2026-12-03 — Windows temporary folder cleanup waits out busy folders

- On Windows, temporary folders used for commit messages, provider installs and similar work are now removed even when another program briefly holds them, instead of failing the operation. Cleanup gives up after seven retries if the folder stays locked.

## 2026-12-03 — Windows web browser test fixes

- The web app's browser tests no longer fail on Windows for path-separator, line-ending or timing reasons.
- Minimap wheel scrolling is now covered with reduced motion enabled.

## 2026-12-03 — Windows landing worker startup

- Retry the affected test file once when a Windows Vitest worker times out before collecting it.

## 2026-12-02 — Branded empty, launch and all-clear screens

- New chats, empty project views, the hosted connection screen and the startup splash now carry a static CodeShip illustration drawn in your active theme's colours with one short line of plain copy.
- When no thread is open and every active agent has finished without pending questions, approvals or failures, the idle view switches to a dedicated "All clear" screen.
- Forced colours hide the decorative illustrations while keeping the plain copy readable, and a brief one-shot entrance plays only at Calm or Expressive motion when reduced motion is off.

## 2026-12-02 — Bundled default Inter and JetBrains Mono fonts

- CodeShip now bundles the variable `Inter` and `JetBrains Mono` OFL-1.1 webfonts (with OFL license notices under `/licenses/`) as the default sans-serif and monospace font pairing, so web and desktop clients render consistent typography even when neither font is installed locally.
- Critical Latin variable `.woff2` subsets are preloaded and paired with metric-matched fallback `@font-face` rules to eliminate cold-load layout shifts.
- Custom font-family settings for UI, code, composer, and terminal continue to override the bundled defaults.

## 2026-12-02 — Live theme preview in the command palette

- Highlighting any theme while browsing **Change theme** (or searching themes) in the command palette now previews it live across the app without saving it yet.
- Moving off a theme, pressing **Backspace**, or closing the command palette restores your previous theme right away; selecting a theme saves it as before.

## 2026-12-02 — Safer macOS command process checks

- The server checks command process start times without creating a separate process group for the lookup.

## 2026-12-02 — Monitoring names the longest-running helper in "Waited on helpers"

- Monitoring: the "Waited on helpers" weak point now names the chat's longest-running helper in monitoring details and fix chats.

## 2026-12-02 — Diff word-emphasis highlight restored

- Fixed inline word-level diff highlights (added and removed spans) falling back to Pierre defaults instead of the app's theme emphasis tint.

## 2026-12-02 — One-line fleet status strip

- Added an opt-in **Fleet status strip** toggle under **Settings → General** that displays a
  fixed-height, single-line strip of status icons for active chats across all connected machines at
  the bottom of the sidebar, sorted by status priority.
- Each icon exposes a plain-word accessible name and tooltip and can be navigated by keyboard
  (`ArrowLeft`, `ArrowRight`, `Home`, `End`, `Enter`) or clicked to jump straight to that chat.

## 2026-12-02 — Fork release stages the Vite web asset manifest

- Maintainers: `release-fork.yml` now copies `apps/server/dist/client/.vite/manifest.json` to `vite-manifest.release.json` before uploading `js-bundle` so `release-desktop.yml` restores it and the CLI archive smoke test passes.

## 2026-12-02 — A stopped landing stops its relaunch, and a conflict says so

- Maintainers: stopping a landing that had rebased onto a newer main now stops the landing it relaunched and that landing's checks too, also on a remote host, instead of leaving them running.
- Maintainers: a landing that stops on a rebase conflict prints `{"status":"conflict"}` like every other outcome, so a remote landing reports `conflict` rather than `remote-failed`.

## 2026-12-02 — Landings and their tests work on Apple's git and a nearly full disk

- Maintainers: on Apple's git 2.39, a landing in a partial clone fetches its rebase's file versions before the rebase again, including when the branch has commits not yet pushed. The landing tests pass on that git and no longer depend on the host's free disk space (`T3_LANDING_MIN_FREE_BYTES` sets another floor than 10 GiB) or on how fast macOS reaps a killed process.

## 2026-12-02 — Notification sounds that tell events apart

- Settings → General → Thread notifications has a new "Different sound for each event" option when sound is on. Done, Needs you and Failed each get their own sound, an on/off switch, a volume slider and a Preview button.
- Bursts play one sound (a more urgent event still gets through), at most four sounds play per minute, and the thread you are looking at in a focused window stays silent.
- Nothing changes until you turn the option on.

## 2026-12-02 — Linked environments use reachable addresses for link-back

- Link-back prefers HTTPS, including the server’s T3 Connect tunnel, and skips addresses that cannot carry peer credentials securely.
- If no usable address is available, CodeShip reports it before creating a pairing code.

## 2026-12-02 — Pi extension startup on Windows

- Pi retries when a concurrent Windows reader briefly locks its MCP extension during an update.

## 2026-12-02 — Portable server tests

- Run Codex launch and auth-watch tests without a Codex installation, and verify deeply nested snapshot bytes on Windows.

## 2026-12-02 — Repository slots grow faster when landing is idle

- The automatic limit on active implementation threads can grow by two slots per repository when the fleet's estimated median landing wait is under 2 minutes and at least 4 check slots were free at every sample that day.
- When the estimated median landing wait exceeds an hour, the limit drops by two slots to ease the backlog. The tuner still makes one decision per day and keeps the automatic limit between 3 and 8.

## 2026-12-02 — A send to an idle thread at the repository cap now waits instead of failing

- When an agent or a linked machine sends a message or attachments to an idle implementation thread and its repository is at the concurrency limit, the send is no longer refused with `repo_capacity_full`. It is queued on the thread, held, and the result says `delivery: "queued"` with a `queuedReason`. The thread starts by itself, oldest send first, when a slot frees; the limit still never goes over. Later agent sends to that thread join the same line in order. Your own messages from the app still start at once and release what waits.
- Maintainers: `RepoCapWakeQueue` admits the held sends through the same reservation a fresh wake takes. It rechecks every 30 seconds and when a run ends or a thread is archived, deleted or settled.

## 2026-12-02 — Scheduled delivery

- The central delivery schedule can now pick up CodeShip work and ship it through CodeShip’s existing landing gate.

## 2026-12-02 — Scroll-edge shadows and sticky current-prompt header

- Added CSS scroll-driven top edge shadows to the sidebar, conversation timeline, and diff panes that appear only once scrolled and step aside in forced-colors mode.
- Added a compact one-line sticky header during active agent turns that keeps your current prompt in view while scrolling and jumps back to the prompt row on click.

## 2026-12-02 — Windows CI verification finds runs when GitHub's filter lags

- The landing verifier checks recent Windows CI runs for the exact commit when GitHub's commit filter returns no matches.

## 2026-12-02 — Cleaner suggested CLI commands on Windows

- Commands that `t3` prints for PowerShell, such as `t3 up --base-dir C:\Users\you\.t3`, no longer wrap flags and plain paths in quotes. Values with spaces or special characters stay quoted.

## 2026-12-02 — Windows fixes for layout commands, previews, checkpoints, commits and device tools

- On Windows, a project's `t3.json` worktree layout command that quotes a path (for example one with spaces) now runs as written instead of failing.
- On Windows, editing a stylesheet or script that an open HTML preview loads now reloads that preview, as it already did on macOS and Linux.
- On Windows, restoring a checkpoint in a project that is a subfolder of its repository now completes instead of reporting that untracked files remain.
- On Windows, committing or reviewing changes from a project that is a subfolder of its repository no longer fails while files are still conflicted.
- On Windows, two cleanups of old device tool installs running at the same time no longer fail with "operation not permitted".
- Checkpoint restores now remove every file they should even when T3.CodeShip was started with Git's pathspec environment variables (such as `GIT_LITERAL_PATHSPECS`) set.
- Restored the Windows server checks that blocked landings after the latest upstream sync.

## 2026-12-02 — Windows provider checks

- Reuse the managed Cursor SQLite store during sandbox prewarm so Windows can remove the workspace database after sessions close.
- Run more OpenCode, ACP Registry, and GitHub transport checks on Windows with native fixtures.

## 2026-12-01 — Maintenance: ACP Registry tar test no longer times out on macOS

- Maintainers: the ACP Registry tar-archive test now reaches its 1 MiB listing with 1,450 files under long nested paths instead of 5,000, and builds the archive with `COPYFILE_DISABLE=1`. On macOS tar otherwise read Mac metadata for each file, and each extra file cost disk time, which pushed the test past its timeout.

## 2026-12-01 — Antigravity connection errors are named and retryable

- When Antigravity loses its connection to Google, before or during a reply, the failed turn now says so, carries the HTTP status and is marked retryable, instead of "Antigravity stopped this turn because of an error."
- Other Antigravity errors now show their own first line, with secrets removed.

## 2026-12-01 — Antigravity models come back once their quota reads free again

- When an Antigravity account refuses a Gemini or third-party model for quota, that model is held only until a newer usage reading shows its quota has room again. Before, the hold lasted until the refusal's reset time even after the quota had recovered. Delegation, Auto routing and the model list now offer the model again as soon as that reading arrives.

## 2026-12-01 — A refused Antigravity quota waits an hour before a reading frees it

- An Antigravity quota that refused a model is freed by a usage reading only when that reading was taken at least an hour after the refusal. Antigravity can refuse while its usage bar still shows room, so an earlier reading could have retried the refused model over and over.

## 2026-12-01 — Worktree release ignores a harmless macOS git notice

- Releasing a finished worktree no longer stops with "Incomplete Git inspection" on Macs whose Command Line Tools git reports `child setpgid ... Operation not permitted` while still succeeding. Any other git warning still stops the release.

## 2026-12-01 — Unpushed base commits on Azure DevOps are refused up front

- Starting a thread or a remote delegate from a commit that was never pushed to Azure DevOps now says to push it first, before any thread is created. It used to create the thread, which then failed with "the remote end hung up unexpectedly".

## 2026-12-01 — Command receipts for t3_command_run

- Every `t3_command_run` command now leaves a receipt the server writes itself: the command, its folder, the git checkout and commit it started at, its exit code, and the SHA-256 of the last output its end reported. The new `t3_command_receipts` tool lists a thread's receipts, newest first, so a test or build result can be cited from the record instead of the agent's own summary.

## 2026-12-01 — Finished commands show a one-line receipt

- Finished command rows in the chat, on web and mobile, now show how the command ended: a check on success, then its duration, exit code and output line count. A failed command keeps its failure mark. Any part the provider did not report is left out, so Claude commands show no exit code, and a command whose start and end arrived together shows no duration.
- A folded turn now adds the total time spent in commands (background monitors excluded), for example "Worked for 8m · 14 tools · 6 files · 3m in commands".
- Claude turn usage no longer shows a made-up reasoning token count of 0.

## 2026-12-01 — Monitoring counts compaction time as time lost

- Monitoring now counts the time a chat spends compacting its context as time lost, so "Context compacted" chats are ranked by the minutes they lost instead of showing none. Chats already analyzed are analyzed again.
- OpenCode: an automatic compaction in the middle of a turn no longer reports the whole turn as its duration.

## 2026-12-01 — The delivery manifest names CodeShip's iteration and secret scan

- Maintainers: `project.agent.yaml` now gives the Azure DevOps iteration path and states the landing the shared delivery engine uses, and delivery-engine runs on CodeShip pass the shared secret scan as well as `vp run check:changed`.

## 2026-12-01 — Diff and tool colours in themes

- Themes can set their own colours for added, removed and hunk-header lines in diffs and
  for running, successful and failed tool calls, with backgrounds for diff lines. Themes that leave
  them out get colours derived from their palette.
- The theme editor lists these colours under "Diffs and tool calls" in advanced mode, with
  a button to return any of them to the derived colour.
- The blue and orange diff colour scheme still takes precedence over a theme's diff colours.
- The theme editor's contrast check covers diff tints on both surfaces, changed-word emphasis
  and tool text, and a typed diff colour that is not valid is flagged instead of kept.
- The blue and orange diff scheme uses a darker orange for removed-line text in light mode so it meets contrast guidelines.

## 2026-12-01 — Edit rows show their size and first hunk

- Edit rows in the chat show how many lines they added and removed (`+12 -3`) without expanding
  them.
- Expanding any edit, not only a failed one, now shows its first hunk (up to 40 lines, syntax
  coloured) above **Open diff**. The row takes its final height as soon as it opens, so the
  timeline no longer jumps when the diff arrives. Shared (guest) chats still show no diffs.

## 2026-12-01 — Icon bench for brand-mark candidates

- Maintainers: `vp run icons:bench` renders brand-mark candidates at every size CodeShip draws them (16 to 1024 px, 1x and 2x, as the bare mark and the app tile), with blur, greyscale, Android and iOS masks and a Dock row, into one contact sheet. It prints how much of each rendition is anti-aliased, with gates at 16 and 20 px. `docs/operations/brand-icons.md` lists every place the mark and app tile are drawn, with their sizes.

## 2026-12-01 — Identity rail for projects and machines

- **Settings → Appearance → Identity rail** adds a 2px colored line to sidebar rows and a hairline
  under the chat header, so you can tell which project or machine a chat belongs to before you
  type. Choose **Project** (default), **Machine** or **Off**.
- Rail colors are checked for at least 3:1 contrast against the sidebar, the chat header and the
  active, selected and hovered rows in every built-in theme, and stay clear of the reds and ambers
  that status uses. Projects use their icon color, on web and mobile alike. A machine's rail is its
  badge color, so one machine never shows two.
- **Machine colors** in Appearance lets you pick a color for each machine, or leave it on
  **Automatic**, which skips colors you picked. It recolors the badge too, so it shows whatever the
  rail setting is, follows you to your other devices, and has a reset for all picks.
- Projects whose automatic color was red, rose, orange, amber or yellow now get pink or lime, so
  they don't read as a status.
- Machine badges no longer use red or amber, so a machine that had one now shows a new color.
- The project label and machine badge stay, and forced-colors mode shows a short letter tag
  instead of the line.

## 2026-12-01 — A landing conflict in the landing scripts no longer wedges the worktree

- Maintainers: when a landing's rebase conflicts in the landing script or a lock hook, it now stops with the conflict and leaves the branch as it was. Before, every ref update failed on the half-rebased file, `git rebase --abort` included.
- The lock hooks run a copy of the check that the lander saves in the git folder beside its lock, not the checkout's scripts, and the lander's own rebase runs no hooks.

## 2026-12-01 — Manual steps of one cause show as one item

- Agents now mark each manual step with its class (the root cause), why it needs you (money, a bot check, a legal requirement, hardware or break-glass), the check that closes it and the work item that fixes the cause. Steps of one class from any machine show as one item under **Same cause** on the Manual steps page and the mobile thread list, counted once in the badge; open it to decide each step.
- Agents refuse to file a step for any other reason, close a step once its check passes, and open a work item to fix the class when a second step of it appears within 30 days.

## 2026-12-01 — A chat that starts right after your computer wakes no longer fails on an MCP sign-in

- When renewing an expired MCP sign-in failed just after a wake, a Claude chat that started within the next minute stopped with "Claude has not renewed an expired MCP sign-in yet", and a delegated task stayed failed. The chat now waits for the next try, up to three tries a minute apart, and then starts. It shows that message only when a renewal is still running after four minutes.

## 2026-12-01 — A usage-limit stop no longer counts as a failed run in Monitoring

- Monitoring listed a chat under "Runs failed" when a usage limit had stopped one of its runs, and counted that run's whole working time as lost, although "Stopped by usage limits" already counted the same stop. A run whose last error is a usage limit now counts only under usage limits. A run that failover carried past a limit and that then failed for another reason still counts as a failed run.
- Past chats are analyzed again, so their weak points and lost time change too.
- A fix chat for "Runs failed" is now told that time lost is the working time of the failed runs and that usage-limit stops are counted elsewhere.

## 2026-12-01 — Motion levels and a pause for looping indicators

- **Settings → Appearance → Motion** replaces the panel animation slider with **Off**, **Calm** and
  **Expressive**. Calm, the default, slides panels briefly and runs spinners, pulses and shimmer
  only in the chat in front of you. Your old slider value carries over: 0 ms becomes Off, up to
  200 ms Calm, longer Expressive.
- **Pause continuous indicators** stops every looping indicator, in Settings or from the command
  palette. While your system asks for reduced motion, every loop stays still. The Calm preset now
  also lowers Expressive motion to Calm.

## 2026-12-01 — Delegated tasks stay on the Claude account they name

- A delegated task, new thread or scheduled run that names a Claude plan account without Auto now
  runs on that account. Before, adding any pay-per-use Claude account, even a disabled one, could
  silently move it to another account.
- With **Switch accounts at usage limits** off, a thread on a plan account you picked now stays on
  it and waits for its reset at a limit. Before, a pay-per-use account could let its next turn move
  to another account. **Usage** now says which threads still move. With switching on, limited
  threads switch as before.
- Leaving a pay-per-use account for plan capacity now keeps the model and options you chose.
- A pay-per-use account that is signed out, disabled, turned off for the project or barred from
  background work no longer changes the order of your plan accounts for that work.

## 2026-12-01 — Child chats can nest under their parent

- A new opt-in setting, **Nest child chats** (Settings → General, or the command palette), lists
  forks and launched chats under the chat they came from, folded by default with a count, up to
  two levels deep. It works on web, desktop and mobile, and pins and folders still decide where a
  chat lists.
- On web and desktop, **Show only this chat's family** in a row's context menu or the command
  palette shows only the chat that family started from and every chat that came from it, behind a
  strip that clears the filter.

## 2026-12-01 — Pay-per-use Claude accounts stop at their free grant

- CodeShip now stops a pay-per-use Claude account once its estimated spend this cycle reaches its grant less a 10% safety margin, even while Anthropic still accepts calls. Nothing more is routed to it until the next cycle. Usage → API credits and agents' usage readout show **Grant used: stopped by CodeShip**. Spend that cannot be fully priced, or history that cannot be read or is shared with another account, counts as spent. Raising the grant lifts the stop once the estimate is back under it.
- If Anthropic reports a payment or charge for an account (anything other than "credit balance is too low"), CodeShip disables that account and shows why. Turn off automatic reload in Anthropic Console billing, enable the account again, then use **Check API credit** to lift the stop.
- **Check API credit** does not run on an account stopped at its grant.

## 2026-12-01 — Provider update tests skip POSIX-only installs on Windows

- For people who work on T3.CodeShip: five provider update tests that build POSIX-style npm, pnpm and Yarn installs no longer run on Windows hosts that can create symlinks, where they always failed and blocked landings whose changes selected them.

## 2026-12-01 — Quota-aware Auto for new work

- On environments participating in the canary, choose **Auto** to let the destination pick an eligible account and model for a new thread, delegation or scheduled task. It checks funding, remaining allowance and the providers needed for upcoming workflow rounds. An established conversation keeps its provider. When Auto has no eligible route, a launch is refused before any thread is created, and an assignment-isolated review routes only among Claude accounts.
- Usage meters exposed through MCP now include the percentage remaining and the time until a reported reset. When every candidate is limited, a one-time scheduled task can wait for the earliest known recovery.
- A scheduled task's `excludeVendorFamily` constraint also steers quota-aware Auto. When no other vendor family has room, the task still runs on an excluded one. Tier constraints don't change quota-aware picks, which always use each provider's top Auto profile.
- Maintainers: every fresh quota-aware Auto launch (chat, delegation, `t3_thread_launch`, scheduled task and Auto reviewer) goes through `AutoQuotaRouting`. It keeps the AB#7420 guarantees (project permissions, runtime modes, required options, pins, named targets, child affinity, provider-then-account rotation when meters are unknown) and reads its rotation from recorded starts, so it survives a restart. It commits each decision on the run inside its admission permit and a retried command keeps its first route, so it replaces the in-memory `FreshAutoLaunchLedger`, which has no reservations left to release. Its workflow protection, built from accepted workflow declarations, also keeps the cross-provider combinations that brainstorms and reviews need, so it replaces the separate `CrossProviderWorkflowLedger` preservation in the entry below, which had no caller yet. Removed the duplicate `FreshAutoSelector`, the unwired `AutoQuotaAllowance` evaluator with `AccountRouting.usableAllowances`, and the `ProviderWorkflowRequirements` stage model with `@t3tools/shared/providerWorkflow`.

## 2026-12-01 — Restarting a stalled run recovers it instead of counting as a steer

- When T3.CodeShip restarts a run after a usage limit, the restart is now recorded as a recovery. Monitoring counts it as a retry and no longer reports it as "Restarted to steer" with advice to give the whole brief up front. Only a message you send while a run is going counts as a steer.
- An agent can now recover a run whose provider went silent by sending `t3_thread_send` with `mode: "restart"` and `continuationOfRunId` set to that run. The run restarts as a recovery, even when the agent works on a different task. Before, such a restart from another task waited in the queue behind the stalled run and never started. A restart that names a run that is no longer the chat's running run is refused.

## 2026-12-01 — Remote landings survive a dropped SSH connection

- Maintainers: a landing offloaded to another machine (`land --remote`) now runs detached there, so a dropped SSH connection or a sleeping laptop no longer kills it hours into its checks or its wait for the turn. The lander reconnects and picks up the output where it stopped, and stopping the lander stops the remote run. It reports `remote-disconnected` only when it cannot reach the run again for about a quarter of an hour.
- Maintainers: the remote probe reports the checkout's folder as it is on disk, so `~/Projects/CodeShip` is found under its real name on case-insensitive volumes.

## 2026-12-01 — Render budget check installs its browser

- Maintainers: `vp run check:changed` installs Chromium before the render budget runs, so a web or shared source change no longer fails the Windows check for lack of a browser.

## 2026-12-01 — Maintenance: the render budget check passes on macOS

- Maintainers: the app render scenarios open the diff panel with the same shortcut the app binds (Cmd+D on macOS, Ctrl+D elsewhere), so `node scripts/render-metrics.ts check` and `vp run check:changed` no longer time out on a Mac.

## 2026-12-01 — The per-repository implementation cap tunes itself from landing waits

- The fleet-wide cap on active or landing implementation threads per repository now moves between 3 and 8 by itself, at most one step a day: up when yesterday's fleet median wait for the landing turn was under 10 minutes and at least 2 check slots stayed free all day, down when that wait was over 30 minutes. It starts at 4, each server keeps its value across restarts, and a machine that sat out some days takes the newest decision a linked machine made instead of tuning from a stale value. `T3CODE_REPO_IMPLEMENTATION_CAP` still sets a fixed cap that wins.
- `orchestrator_capabilities` reports the cap in use per repository (`capacity.repoImplementationCapByRepo`), its latest tuning decision (`capacity.repoCapDecisionByRepo`) and yesterday's local landing-turn wait (`capacity.landingWaitForTurnByRepo`), so linked machines tune from the same numbers. Older linked machines that do not report them still count.

## 2026-12-01 — Retired settings stop following you between machines

- Settings that are no longer shared between machines are now dropped from each machine's shared settings and refused when a linked machine still sends them, instead of being passed between machines forever.
- Maintainers: `RETIRED_SHARED_SETTING_KEYS` in `packages/contracts/src/sharedSettings.ts` lists shared keys that are gone, and `migrateRetiredSettingsKeys` in `apps/server/src/serverSettings.ts` is the one place a retired or renamed `settings.json` key is mapped to the keys that replace it when settings load.

## 2026-12-01 — Review a linked agent’s settlement request

- In Machines & access or mobile Connections, review the caller and exact chat before approving or
  denying a one-time settlement.

## 2026-12-01 — Chats that handed off their remaining work settle instead of waiting for you

- An agent's guidance for settling a chat no longer treats a follow-up it filed for an automation, or work another chat holds, as unfinished. Once the chat's own requested work is done and verified and nothing it started is still running, it settles and names each handed-off item as pending with its link. Before, such chats stayed active with nothing left to wake them until you came back to ask.
- A chat with its own unmerged commits or a failed check still stays open, and an agent may not file work it can do now just to settle.
- Maintainers: the MCP tool-use evals add `settle-answer-after-handoff` and `settle-after-landing-with-handoff`.

## 2026-12-01 — Chats no longer settle while a finished command or delegate is reporting back

- A chat waiting on a background command or delegated task no longer auto-settles in the moment that work finishes, before the agent has read its result. Such chats used to drop out of the active list and reappear a second later.

## 2026-12-01 — Chats sharing a worktree settle without stranding its work

- A chat that shares its worktree with another active chat, such as one it launched with
  `create_threads`, now settles on its own instead of staying active forever. The last active chat
  in that worktree keeps its unmerged work in view and gets its pull request, and the "run when the
  thread settles" action waits for it, so it never runs under a chat still working there.

## 2026-12-01 — Maintenance: the slot-contention test now runs on macOS

- Maintainers: the `SQLITE_NOTADB` slot test in `scripts/check-changed.test.ts` matched the slot by its unresolved temp path, which never equals the resolved path macOS reports, so it injected no failure there.

## 2026-12-01 — Agents stop starting duplicate work and children in removed worktrees

- `delegate_task` and `t3_thread_launch` take an optional `scopeKey` naming the work, such as a work item id. While a task or open thread with that key is still running, the agent gets it back (marked `existingForScopeKey`) instead of a second one; two launches for the same key at the same moment start only one.
- `delegate_task` and `create_threads` refuse to start a child in, or from, the caller's worktree once that worktree has been removed, instead of creating a thread bound to a folder that no longer exists.

## 2026-12-01 — Status shapes, unread markers and one-shot moments

- Every chat status in the sidebar now has its own shape, drawn in the text colour, so states
  stay apart in greyscale and Windows high contrast. Goal and usage limit no longer reuse the
  working and failed shapes.
- A finished chat you have not opened keeps one dot on its row until you open it. It replaces the
  row's other marker rather than adding one.
- When a chat finishes, needs you or fails while you watch, its row plays one short moment
  (under half a second) that settles into the marker: a sweep, a beacon, or a colour change.
  Moments never replay when you scroll or reopen the sidebar, a burst plays one, and Off or
  reduced motion plays none.
- Themes, including imported theme files, can set optional colours for calm, attention, alarm
  and done-unread status, as text and surface (`statusRoles`). Themes without them look the
  same as before.

## 2026-12-01 — Monitoring's "Stopped by hand" counts only your stops

- **Stopped by hand** in Monitoring now counts only runs you stopped with Stop or Force stop, and
  only their time as lost. Before, it also counted runs a scheduled task skipped, runs an agent
  stopped and child chats stopped along with their parent. Their failures were then counted twice.
- An agent that stops a chat without giving a reason is now shown as **Stopped by an agent**, and a
  chat stopped along with its parent as **Stopped with its parent**. Before, both read **Stopped by
  user**.
- Stored analyses are made again with the new count.

## 2026-12-01 — The upstream sync goes first on the files it resolves

- Maintainers: while the weekly upstream sync resolves conflicts, other changes to those files, and to the files that import them, wait to land. `land` and the pre-push check name the time the hold ends; every other change lands as usual. A sync that stops renewing its hold frees main within 90 minutes.

## 2026-12-01 — The ThreadPage token can come from 1Password

- **Settings → Threads → ThreadPage** takes the token from a secret source such as 1Password, as well as typed in. A token rotated only in 1Password is picked up the next time ThreadPage refuses the old one, so Manual steps and scheduled checks keep working without pasting it on every machine.
- After a refusal, the server reads 1Password again at most once a minute, then less often, up to once an hour while nothing changes, to stay under the service account's daily read limit. **Refresh provider status** in **Settings → Providers & models** reads it at once.
- When the token cannot be read from its secret provider, Manual steps says so and links to the setting, and a scheduled task's ThreadPage check answers `not_connected`.

## 2026-12-01 — An agent's turn-end settle or archive survives a server restart

- When an agent settles or archives its own chat during its turn, the request is now saved with the chat. If T3.CodeShip restarts or updates before the turn ends, the chat still settles or archives once the turn completes. Before, the request was lost and the chat stayed active. As before, a failed turn leaves the chat as it was, and so does pinning, snoozing or unsettling the chat, or sending it a new message, before the turn ends.

## 2026-12-01 — The update popup shows every change, with a time that does not drift

- The update popup now lists all the changes of each release, in the order the release notes give them. Before, a wrapped line counted as a change of its own, only the last few lines showed, and each was cut at 220 characters.
- Every release in the popup is headed the same way, by its version and when it was cut, for example "2026.1201.10 · today at 9:02 AM". A relative age ("14h ago") sits beside the time only when the exact time is known, so a release known only by its day is never given a false age.
- Releases named by their day, such as 2026.1130.9, show that day. A release with more changes than the popup holds says how many more are on GitHub.

## 2026-12-01 — Every update leaves a receipt

- After each update, the server writes a receipt when it next starts. The receipt records the old
  and new version, how long the server waited for running work to finish, how many agent turns the
  restart cut (per provider), and how many awaited background commands were lost. It also records
  whether the installer applied the update, rolled it back, failed or never ran, with its log when
  there is one. For each chat that was active just before the update, it records how much of that
  chat's first turn afterwards came from the provider's prompt cache.
- Agents can read the receipts with the `t3_environment_update_receipts` tool.

## 2026-12-01 — Upgrade chaos harness gates every merge

- Maintainers: a new CI job, Upgrade Chaos, runs on Linux, Windows and macOS. It boots real servers with a fake provider CLI that streams tokens and calls T3 tools, then swaps to the next release mid-turn, rolls back, and kills the server during an app tool call. It captures each agent's `tools/list` and fails when the tool list drifts. It also kills the server or a child agent while a parent waits in `delegate_task` and right after an interrupt, and checks that the right turns resume in the right worktree and that parents wake (AB#8097). Known update defects are recorded as expected failures linked to their fixes (AB#8111 frozen tool list; AB#8103 pinned install, in the desktop update tests), so the job stays green until a fix flips its case. Run it locally with `T3CODE_UPGRADE_CHAOS=1 vp test run` in `apps/server`.

## 2026-12-01 — Updates from T3 Code (266e92fa9d)

- T3.CodeShip now tracks issues: connect GitHub, GitLab, Azure DevOps, Forgejo or Linear (several accounts and teams), browse and filter them on the new Issues page on web and mobile, save filter views, and link issues to chats so agents can read and update them.
- Durable workflows arrive on web and mobile. A run can ask you questions with described choices, carry tags and a subject you can search by, and named pools cap how many runs work at once.
- Agents can read, open, update and merge pull requests, read failing CI logs and re-run checks, and land a whole GitHub stack in one merge, all through T3.CodeShip's tools.
- Linked environments go further: link several at once, read and join their chats, open their localhost previews and forwarded ports on this machine, and see every machine on the new environments map.
- The whole app is translated into every supported language. On a Mac you can dictate with Apple Speech, and dictation keeps recording into its chat when you switch away.
- A project can now cover several repositories, worktree layout commands run only after you approve them, and `t3.json` can name sparse-checkout patterns for new worktrees.
- Side chats, subagents and linked chats open the same way everywhere, cmd+K can settle, pin or snooze the current chat, starting providers show their real startup step, and many smaller fixes and speedups come along.

## 2026-12-01 — Usage meters keep one warning threshold

- Maintainers: the check that every web and mobile usage meter reads the shared warning threshold now also catches a cutoff compared against a variable named `percent`, the form the mobile API credit bar used.

## 2026-11-30 — Migrations keep the previous release able to open the database

- Maintainers: a new test migrates a database to the previous release's migrations, then to
  HEAD's, and fails when the previous release could no longer read it: a dropped or renamed
  table or column, a changed column type, a column that became NOT NULL or generated, a new NOT
  NULL column without a default, a changed primary key, or a dropped unique key. Drop something
  only after a release has shipped without reading it and listed it in
  `apps/server/src/persistence/retiredSchema.json`. This keeps going back one release safe
  without restoring a snapshot.

## 2026-11-30 — Release notes no longer conflict between changes

- Each change now adds its release note as its own file, so changes landing at the same time and
  updates from T3 Code no longer conflict over a shared file. The Release notes dialog and GitHub
  releases show the same list as before.
- The update from T3 Code writes its release note from the titles of the changes it brings in.

## 2026-11-30 — Running tools shimmer without repainting, and streamed text fades in faster

- A running tool's label in the chat now uses the same light sweep as Thinking, which the GPU moves without repainting the text. The old label shine repainted the row on every step for as long as a tool stayed silent. Reduced motion keeps the row still, and calm status colours show its label at full contrast without the sweep.
- Each new paragraph of a streaming answer now fades in over 180ms instead of 600ms, so the text no longer trails the words it shows. Reduced motion still shows it at once.
- Paragraphs of an answer that has finished streaming no longer render again when the answer completes.
- Maintainers: `node scripts/render-metrics.ts check` replays a 300-event agent turn (40 tools, commentary, a growing diff and the answer) with the other render scenarios, and fails when a scenario's React commits grow more than 15% over `apps/web/test/render-baseline.json`. Long tasks are recorded and only warn. CI's Test Web job runs it, and `vp run check:changed` runs it when web or client-runtime source or the harness changes.

## 2026-11-30 — Antigravity turns that wait on a timer no longer fail as stalled

- When an Antigravity model sets one of its own timers (its `schedule` tool) and waits in the turn, T3.CodeShip now waits for the timer instead of aborting the turn after 10 silent minutes with "Antigravity model request stalled with no stream progress". A turn that stays silent for 10 minutes after its timer was due still counts as stalled and is retried once.
- A timer left behind by a cancelled turn no longer stops later turns that have already answered from finishing when the agent holds them open.

## 2026-11-30 — Chats that wait on a launched chat or a follow-up settle right away

- With "Settle agent-started chats" on, a chat that was held only by a chat it launched now settles as soon as that chat finishes, settles, is archived or is deleted, instead of up to a minute later. A chat held by a scheduled follow-up settles as soon as the follow-up is turned off, deleted or runs out.
- Maintainers: the server logs each auto-settle decision with the thread id, the rule and what held it, and keeps the last 200 decisions in memory for diagnosis. The index of launched chats now covers only active ones.

## 2026-11-30 — Settling or archiving a parent asks about its running child chats

- Settling or archiving a chat whose child chats still run now asks first, with their count and titles: stop them and go on, keep them running and go on, or cancel. If a child cannot be stopped, the chat stays where it is. This applies on web, desktop and mobile, from the row's Settle button, menus, the command palette, shortcuts, drag-to-settle and multi-select, which asks once for all selected chats.
- When an agent settles or archives such a chat with `t3_thread_organize`, it still goes ahead, and the result lists the children that keep running so the agent can stop them.

## 2026-11-30 — Linked machines that are rarely on keep their links

- A link to another machine now renews whenever that machine answers or calls in during the last 20 days before the link expires, instead of only on an hourly check in the last 10 days. A machine that is off or asleep most of the time keeps its link if it is on for a few minutes once in that time, so it no longer needs a new pairing code. The other machine must run a version that accepts renewal; Settings shows "Update <machine> so this link can renew itself" when it does not.

## 2026-11-30 — The brand mark comes from one source

- The app mark in web, mobile, the iOS widget and every generated icon now comes from a single definition, so a logo change can no longer leave one surface on an older shape. Icons look exactly as before.
- The production icon files are renamed from `black-*` and `t3-black-*` to `codeship-*`.

## 2026-11-30 — The theme editor checks contrast

- The theme editor lists every text or control color that falls below WCAG AA on its background, with its ratio and the one it needs. **Fix** changes only that color's lightness until it passes, **Fix all** does that for every listed pair, **Undo contrast fix** restores the colors, and **Greyscale preview** shows the app without color.
- Every built-in theme is checked against the same list in CI, in both appearances, including Paper & Graphite's terminal colors.

## 2026-11-30 — Windows landings survive a briefly held lock file and git 2.43

- For people who work on T3.CodeShip: on Windows, a landing crashed with `EPERM` when something such as a virus scan held its lock file open at the moment it replaced it. It now retries that replacement for up to 2 seconds. The hook tests no longer expect `git checkout -b` to be refused on a git, such as 2.43, that never tells the hook about a branch switch. A landing now checks the branch as well as the commit, so switching to a new branch at the same commit during its wait stops it with `head-moved` instead of rebasing the wrong branch.

## 2026-11-30 — Preserve cross-provider combinations for brainstorms and reviews

- Fresh Auto launches now softly steer unrelated flexible work away from scarce cross-provider participants while another included provider has proven room, and replace prospective preservation with exact remaining obligations once a brainstorm or review workflow is declared.
- Active workflow commitments recheck at each stage, release unused capacity on completion or cancellation, survive server restart reconciliation without prematurely releasing still-running children on wait timeouts, and work across any N eligible providers without promising unknown capacity.

## 2026-11-30 — Background commands no longer keep a helper process each

- On macOS and Linux, a command an agent starts with `t3_command_run` now writes its output straight to its log. It no longer starts a `t3 __command-log` helper that stayed in memory (about 75 MB each) for as long as anything the command started was still running. While the server runs, it cuts a log that passes 8 MB down to its last 4 MB: at once for a running command, and hourly for one that finished but left processes writing to it. On Linux, a command that writes to `/dev/stdout` or `/dev/stderr` by path, such as `echo warn >/dev/stderr`, now clears its earlier output from the log; use `>&2` instead.
- Finished command logs are kept for 7 days, and the oldest go sooner once they add up to more than 2 GB. Records of lost commands stay the full 7 days.

## 2026-11-30 — The mobile theme generator test runs on Windows

- Maintainers: the generate-uniwind-themes test no longer fails on Windows with `Cannot find package 'tailwindcss'`. pnpm links packages with relative symlinks, which dangle when reached through a junction, so the test's temp copy now junctions each package to its real folder.

## 2026-11-30 — Day and night appearance and the Paper & Graphite theme

- **Settings → Appearance** has a **Day and night** mode that switches between light and dark at the times you set (07:00 and 19:00 by default, on this device's clock), without reloading. The command palette and the appearance shortcut offer it too. System stays the default.
- New built-in theme **Paper & Graphite**: warm paper for the day, based on the MIT-licensed Flexoki palette, and calm graphite for the night. Text, inputs, focus and all 16 terminal colours meet WCAG AA contrast in both.
- In Windows high-contrast (forced colours) mode, your message bubbles keep a visible edge.

## 2026-11-30 — Settled threads say why they settled

- Each settled thread now records why it settled: by you, by its agent, after no activity, when its pull request closed, after handing back its result, or when its agent-started work finished. Web and desktop show the reason in the row's hover card and the thread's status line; mobile shows it at the top of the row's long-press menu and in thread details. `t3_thread_read` returns it as `settledReason`.
- A settled thread whose finished work you have not opened keeps its unread dot on the Settled shelf, on web, desktop and mobile.

## 2026-11-30 — A parent chat shows its running child chats

- A chat whose child chats still work (subagents, chats it launched, run forks and work delegated to a linked machine) now shows **↳ N running** in its sidebar row on web and desktop and in the mobile thread list, so a quiet parent no longer looks finished while its children work.
- On web and desktop, hovering the row lists those children by title, and clicking **↳ N running** opens a menu of them to jump to. Children the parent already waits on keep counting under **Waiting on N**, and a machine that cannot be reached adds none, so no child is counted twice or shown running from stale state.

## 2026-11-30 — Bind Auto launches at dispatch with lifecycle reconciliation

- Fresh Auto launches are now bound once per logical launch at dispatch time on the destination server, spreading burst concurrent starts evenly across eligible providers and accounts without double-charging duplicate retries or native subagents.
- Failed starts, cancellations, and pre-send failovers release their reservation once, uncertain provider acceptances stay pinned to their bound owner so retries return to that owner once, late usage readings reconcile cleanly, and server restart adoption hydrates active Auto runs idempotently.

## 2026-11-30 — The repo cap counts landing units, not chats

- An implementation chat delegated with `delegate_task` from a chat that already holds a repository slot now shares that slot instead of taking its own, for up to 3 such children; a 4th child takes a slot of its own. A chat and its sharing children count as one landing unit in `orchestrator_capabilities`' `activeImplementationThreadsByRepo`, and memory admission still applies to each child.
- Implementation children of a landing chat only commit: `t3_command_run` refuses their `landing-turn.cjs land`, `land-rebased` and `push` with the new `landing_not_allowed` error, and the landing chat lands their work.

## 2026-11-30 — Landings renumber a branch's new migration when main took its number

- Maintainers: when two branches each add the next server migration, the one that lands second no longer fails its landing on the conflict in `Migrations.ts`. The landing renumbers its new migrations after main's last one, renaming their files and updating the imports, registry entries and their tests' `toMigrationInclusive`, then reports `renumbered migration 127 -> 128` and goes on. Any other conflict in that file still stops the landing.

## 2026-11-30 — Chats show where they came from

- A chat that another chat launched or forked shows "from <parent title>" in its sidebar hover card (and under its title in search results as "↳ <parent title>"). A scheduled run shows "scheduled: <task name>". Mobile shows the same line in the chat header.
- New "Go to parent chat" command opens the chat's parent. It is in the command palette, the thread menu and sidebar context menu, and bound to `mod+alt+p`. On mobile it is a button in the chat header.

## 2026-11-30 — Auto cross-provider coordination across all eligible providers

- Auto mode now delivers its coordination brief to Antigravity and any orchestration-capable provider (not only Claude and Codex), trims long model catalogs fairly across providers under the 4000-byte budget, prefers another eligible provider for generic `role: "review"` delegations with same-provider fallback while preserving explicit, role-configured and skill-effort targets, and prevents review subagents from recursively delegating another review.

## 2026-11-30 — A waiting chat says why its children are stuck

- Each subagent a waiting chat lists, in the sidebar hover card, the waiting line at the end of the chat and the mobile background work sheet, now says what it needs: Needs approval, Needs input, Failed or Stalled.
- Work running on a linked machine that is offline reads "<machine> offline", and when all the held work is stuck on one offline machine the chat reads "Waiting on <machine> · offline".

## 2026-11-30 — Landing docs put one sentence on each line

- Maintainers: the "Landing on main" section of the development guide keeps one sentence per line, so parallel landings that each change a sentence there stop conflicting on the same giant paragraph. The rendered text is unchanged.

## 2026-11-30 — Background subagents that fail later keep their launch step

- A background Claude subagent that fails in a later turn keeps `providerStepId` from the message that launched it, so the thrash breaker still counts its failure with the rest of that parallel launch instead of as a new retry.

## 2026-11-30 — Final review removed

- Removed **Final review**. Agents already ask other models to review their changes, so the setting, the thread menu switch and the follow-up review message are gone.

## 2026-11-30 — API credit bars share the standard quota warning thresholds

- Claude API credit bars on web and mobile now use the shared `usageLimitTone` warning and critical thresholds instead of a separate 20% cutoff, keeping credit and subscription meters consistent across surfaces.

## 2026-11-30 — Claude API credits read at a glance

- Usage now opens Claude API credits with one line: how much credit is left across all linked accounts and which account is spent first and when it expires. Each account gets one row with a bar, the amount left of its grant and a countdown to expiry, in the order CodeShip spends them, with spent accounts last.
- Plans with no linked API account share one "Not linked" line with the claim steps folded under it, in place of a card of "Unknown" values for each plan. The mobile app shows the same summary.

## 2026-11-30 — Agents check UI changes in the running app

- Maintainers: agent instructions now require every user-visible change to be used in a real client before it lands, as a usability test as well as a render check, with screenshots kept as evidence.

## 2026-11-30 — Parallel tool calls that fail alike no longer trip the thrash breaker

- The run loop's thrash circuit breaker ends a run after 3 identical tool errors in a row. It counted each call of one parallel batch as a retry, so an agent that sent 3 or 4 calls at once and had all of them refused the same way (for example `t3_thread_launch` at a full repository cap) was aborted although it never retried. Calls the model sends in one step now count as one attempt; the same failure across 3 separate steps still ends the run.
- Claude tool and subagent turn items carry `providerStepId`, the assistant message that issued them.

## 2026-11-30 — Windows landing checks stop failing on a mismatched process id

- Maintainers: a landing-turn test that stalls origin's receive-pack now records the stalled shell's Windows process id instead of Git Bash's MSYS id, so its "transport still runs" check no longer fails a Windows check whenever an unrelated process happens to have that number.

## 2026-11-30 — See what a waiting chat still waits on

- Hovering a waiting chat in the sidebar lists the subagents and tasks it still waits on, up to five with a count of the rest. A failed chat that left work running reads "Failed · N still running".
- On mobile, long-press a waiting chat in the chat list and choose Show running work to open its background work.
- The waiting line at the end of a chat lists each subagent and task on its own row, with its own Open and, for subagents, its own Stop; Stop all still stops everything. The mobile background work sheet gets the same per-subagent Stop.

## 2026-11-29 — Landings no longer spend most of their time resetting a kept checkout

- For people who work on T3.CodeShip: before each check, a landing reset its kept checkout with `git clean -x`, which reads every file under each `node_modules` it keeps. On Windows, with a full pnpm install, that one step took longer than the landing allows and kept other landings waiting for the slot. The reset now lists leftovers with `git ls-files --others --directory`, which never enters those folders, and deletes the rest itself.

## 2026-11-29 — Landings stop re-checking a commit that failed twice

- Maintainers: `check:changed` now names the steps that failed or timed out in its metrics file, and `landing-turn.cjs land` records them as `failedSteps` in `t3-landing/landings.jsonl`. Once `check:changed` has failed steps twice on the same code (the same tree, so a rebase onto the same main or a reworded commit does not reset it), `land` refuses a third run on it (`check-backoff`), lists the failed runs with their steps, and asks for a fix; a change to the code or a move of main resets the count. The ship skill now runs targeted `vp test run` and package typechecks before `land`, so the landing is no longer the first test run.

## 2026-11-29 — Your messages start during the automatic update's wait

- Fixed chats that looked stuck for hours overnight. While an automatic update waited up to three hours for running chats to finish, it also held every new message, so a message you sent sat queued until the restart. Now only automatic starts wait: scheduled runs, agents' wakes and messages, and automatic retries. Your own messages and Retry start right away. A manual update and the last minutes before the restart still hold everything, on every backend of the desktop app.

## 2026-11-29 — Pre-send model and effort verification for Auto launches

- ACP, Claude, and Codex adapters now verify the requested model and binding reasoning effort strictly before sending a prompt, failing with a typed pre-send option/model rejection instead of silently downgrading when an effort level is missing, unsupported, rejected, or unapplied; fresh Auto launches retry the next eligible provider with zero prompts sent to the rejected target while manual named efforts remain binding and ambiguous errors never duplicate execution.

## 2026-11-29 — A failed landing brings its worktree's dependencies up to main

- Maintainers: when `landing-turn.cjs land` stops without landing after its rebase changed `pnpm-lock.yaml`, it runs `vp i --frozen-lockfile --prefer-offline` in the lander's worktree. It reports the local and gate vite-plus versions, so `vp fmt` and the commit hooks there no longer format with an older vite-plus than the gate does.

## 2026-11-29 — Fit scripts tests within loaded-machine timeout budgets

- Maintainers: `scripts` package tests (`cli-external-packages`, `knip-schemas`, and `cached-tests`) now run concurrently and within bounded fixtures so `cd scripts && vp run test` fits its timeout budget on loaded machines (AB#5511).

## 2026-11-29 — Validate uncached test lists in check:changed

- Maintainers: `check:changed` now fails fast before running checks if any entry in `uncachedTests` or `hostUncachedTests` is no longer a regular file listed by Git, preventing renamed or replaced tests from silently running cached (AB#6058).

## 2026-11-29 — Landings from partial clones fetch before they rebase

- Maintainers: before each rebase, `landing-turn.cjs` in a partial clone fetches, in one call from the landing remote, the file versions it lacks among main's version of each file the two tips differ in, both sides of every change the rebase replays, and both sides of each main change to the same files, which the rebase reads to drop changes main already has. A failed prefetch only logs, leaving the rebase to fetch as before. Git then has nothing to fetch mid-rebase, where origin once refused a fetch naming a blob the rebase had just merged and the landing failed before any check.

## 2026-11-29 — Destination-server fresh Auto selector (AB#7420)

- Routed fresh Auto launches across interactive, scheduled, CLI, MCP, role-Auto delegate, and Auto reviewer entry points through one destination-server selection boundary so start eligibility and dispatch always agree.
- Balanced fresh Auto across all project-enabled provider instances from the destination registry regardless of the started-thread failover setting, with provider-first rotation on equally eligible unknown meters and full preservation of project permissions, capabilities, options-only targets, pins, named destinations, and native child affinity.

## 2026-11-29 — Landings refuse to start on a nearly full disk

- Maintainers: `landing-turn.cjs land` now stops at once, naming the volume and its free space, when the clone's Git folder or its warm checkouts have less than 10 GiB free. Before, a landing on a full disk failed halfway through a git write and lost its status.

## 2026-11-29 — Agents and clients can see which chat launched a chat

- `t3_thread_list` and `t3_thread_read` now show `launchedFrom` for a chat another chat's agent started, so an agent can follow a launched chat back to the chat that started it.
- A subagent working inside a launched chat no longer counts as that chat's own launched chat, so it no longer holds the launching chat from settling on its own. Subagents that already copied the link lose it on upgrade.
- The web and mobile apps now receive the link, ready for the chat list to show it.

## 2026-11-29 — Passive launch intent and a server-derived user exemption for the repository cap

- `t3_thread_launch` and `create_threads` take an `intent` (`implementation`, `research`, `review`, `plan`, `design` or `brainstorm`). A passive intent stamps its tag on the new thread, holds no repository slot, and so is not refused at the cap; `t3_command_run` refuses the landing turn and `check:changed` from such a thread with `passive_intent_cannot_land`. `t3_thread_configure` reads and switches a thread's `intent`; switching to `implementation` takes a slot, and a review assignment's thread stays a review.
- `t3_thread_launch`, `create_threads`, local `delegate_task`, and switching a thread to `implementation` now pass a full repository cap when the calling turn holds only messages a person typed, in a thread that no scheduled task started directly or through the threads that launched or delegated it. A message another thread steered into the turn, a delegate's result, a queued message an agent edited, or an agent's answer to a question the turn asked withdraws it: an edit of a queued message now records its editor as the message's author, so a person's later rewrite makes it theirs again. A delegated task keeps neither its parent's passive intent tag nor its parent's cap bypass, and a person-requested `delegate_task` past the cap stays on this machine. The server derives this from recorded provenance, so agents cannot claim it, and the new thread records `repoCapBypass: "user_requested"`. `capExemption` stays limited to `broken_main` and `incident`, and is now recorded on the thread too.
- A thread switched to a passive intent while it is landing keeps its repository slot until the landing ends.

## 2026-11-29 — knip and the license check replay across rebases in `check:changed`

- Maintainers: `vp run check:changed` now runs knip's two passes and the third-party license check as Vite+ tasks (`knip:check:files`, `knip:check:exports`, `licenses:check` in `vite.config.ts`) that replay their last result while none of the files they read changed, so the recheck after a rebase over unrelated commits skips them instead of running them cold. `vp run knip:check` runs the same tasks.

## 2026-11-29 — Landers free their warm checkout while they wait on Windows

- Maintainers: a landing gives its warm checkout back as soon as its local `check:changed` passes, instead of holding it through the Windows check, so other landers on the same machine start their checks without queueing behind it. The landing now prints a line when it starts waiting on the Windows check.

## 2026-11-29 — Unattended 1Password reads stay within the daily limit

- CodeShip read each unattended 1Password secret every 5 minutes, which is 288 reads a day per secret. 1Password Individual and Families accounts allow 1,000 service-account reads a day for the whole account, so a handful of secrets could exhaust it and stop every machine at once. CodeShip now reads them at start and checks for changes once an hour, so a rotated value can take up to an hour to arrive.
- The background service guide shows how to allow every field of one dedicated vault with a single anchored sudo rule, so adding a secret needs no sudoers edit, and how to check the rule still refuses everything else.

## 2026-11-29 — A Claude thread keeps the account that wrote its saved thinking

- Claude accepts saved thinking only from the account that produced it. CodeShip no longer resumes or forks a Claude conversation with another account's thinking, which failed with "can't use thinking from another organization"; the thread continues in a fresh Claude session that gets a text summary of the conversation instead.
- With account switching on, an Auto thread with saved thinking stays on its account while that account has plan usage left, even when a higher account in your order has room or it needs an MCP sign-in. When its account is out of usage, your usage-limit settings decide as before: wait for the reset, or continue on another account in a fresh session.

## 2026-11-29 — More desktop, mobile and server tests pass on Windows

- For people who work on T3.CodeShip: the remaining desktop, mobile and server tests that failed on Windows now pass there, and cases that need file symlinks are skipped when Windows cannot create them. A new test checks that an agent installed with `uvx` is found when `uv` lists its package under an equivalent spelling.

## 2026-11-29 — Windows checks no longer time out on worktree and session-host tests

- Maintainers: `check:changed` runs each cached test group with only the environment variables it lists, and that list left out Windows' `PSModulePath`. Without it, Windows PowerShell takes about 20 seconds instead of a quarter of one to load a module (`Add-Type`, the CIM cmdlets), so the storage-cleanup, session-host recovery and parallel-worktree tests timed out inspecting worktrees and ending process trees whenever a landing selected them. Cached test groups, in `check:changed` and `test:cached`, now get `PSModulePath`.

## 2026-11-29 — Every test runs on Windows after each push to main

- Maintainers: the Windows check after a push runs only the tests that push's changes select, so a test left red on Windows stayed hidden until a later landing selected it and its Windows check refused that landing. A new workflow, `windows-suite-fork.yml`, now runs the whole `apps/server` suite in eight shards, the web tests, every other package's tests and the root integration tests on Windows after each push to `main`, so the push that turns a test red shows it.

## 2026-11-29 — Text-generation tests end Claude and Codex like the server does on Windows

- Maintainers: the Claude text-generation tests built their process spawner without the Windows process-tree ending the server uses, so on Windows an interrupted or timed-out CLI left its process running and the tests that wait for it to exit failed. The server and the Claude and Codex tests now share one spawner layer.

## 2026-11-29 — Process-scope tests pass on a Windows test host

- Maintainers: the agent-scope tests that simulate a Linux or macOS server expected the agent launcher at a Windows-style path, but the simulated host resolves `PATH` with that OS's separators. They now expect the POSIX path, so a landing that selects them clears its Windows check.

## 2026-11-29 — Git fixture tests in every package ignore the machine's line-ending settings

- Maintainers: the stable Git config for test fixtures (no line-ending conversion, long paths, no signing, `main` as the first branch) was set only for the server's tests, so on Windows runners, which convert line endings globally, the Forgejo checkout test read files back with CRLF and the GitHub template test failed to add its long fixture paths. The shared test setup now sets it for every package.

## 2026-11-29 — Always-on witness for one-machine scheduled tasks

- A project's machine order for **One machine** scheduled tasks can name an **Always-on witness** (web Settings, or `machineWitness` in `schedule_task`). Its vote counts twice and breaks ties, so with an always-on server and two machines that go off together, the server runs each time on its own, and a task that leaves the server out still runs on whichever other machine is up and reaches the server. Mobile shows the witness in the order. Saving a witness, or adding a machine under one, is refused until each machine new to it is confirmed to run this version; a machine that joins the order and brings in other linked machines clears the witness.

## 2026-11-29 — Speculative Windows check frees the main lease on rebased landings

- Maintainers: `landing-turn.cjs land` now dispatches the Windows `check:changed` for its speculative tip alongside the speculative local check while it waits for the turn. Under the turn, a speculative pass for the same tree and base stands in for a new Windows dispatch, so a rebased landing no longer holds the main lease while a cold `windows-2025` runner runs; without such a pass it still runs the Windows check under the turn. The landing record gains a `speculativeWindowsCheck` phase.
- Maintainers: the temporary Windows-check ref push now retries up to three times with a short pause, since GitHub now and then refuses a new ref with a bare "(failed)" and accepts the same push moments later; one such refusal had failed a landing after its full local check.

## 2026-11-29 — Finished chats an agent started settle on their own

- A chat that another chat's agent launched now settles automatically once its run succeeds and nothing is pending, as scheduled-task chats already did. The chat it came from is recorded, and the launch shows in that chat's run.
- A message you type in such a chat claims it, so it stays active. Messages the server sends for you (recoveries after a network or usage-limit stop, scheduled prompts) and imported messages do not claim it.
- These chats now also stay active while a restore failed, a scheduled task will post in them again, or a chat they launched is still in your active list. The check runs again at the moment of settling.
- The setting is now **Auto-settle finished threads an agent started** under **Settings → Threads → Auto-settle**.

## 2026-11-29 — macOS updates are published again

- The macOS build of 2026.1129.1 still failed its signing check: signing rewrites the native modules the app keeps outside its archive, and the check compared them to their unsigned bytes. Those files are already checked on disk, where a signed program is accepted only if it stays a program, so the archive now records only that they stay unpacked. Mac updates publish again with the next release.

## 2026-11-29 — Landing-turn changes can land again, and landings record how long they hold the turn

- Maintainers: the landing-turn tests pass on Windows again, so changes to `.github/scripts/landing-turn.cjs` clear the Windows check every landing runs before it pushes to `main`. Test fixtures now copy the lander's scripts together with every file they require, including the Windows process-tree script, and the tests' signal server no longer fails when Windows resets a waiting process's connection as a landing ends its process tree.
- Each landing record in `landings.jsonl` now carries a `leaseHold` phase: how long the landing held main's turn, from taking it until the work under it ended.

## 2026-11-29 — Antigravity turns that already answered no longer fail as stalled

- Antigravity sometimes keeps a request open after it has written its final answer and ignores cancel. After 10 minutes the turn failed with "model request stalled with no stream progress" even though the answer was shown. When Antigravity's own session log shows a finished reply with no tool call left, the turn now completes, the stuck Antigravity process is stopped at once, and the next turn starts a fresh one. A stall without a finished reply, or one where Antigravity still runs a background command or subagent, still cancels and retries as before.

## 2026-11-29 — Windows desktop releases build their verification scripts again

- The Windows release job failed to bundle its post-build verification script after the installer-file check started loading electron-builder's helpers, because the bundler followed that import into a package it cannot resolve. The check now loads those helpers only when it runs, and a test bundles every verification script the release builds, so this fails before main instead of in the release.

## 2026-11-29 — The desktop release checks installer-added files byte for byte

- The release's post-signing check now compares the files the Windows and Linux installers add after staging with what electron-builder itself writes. The Windows elevation helper must be electron-builder's own `elevate.exe` apart from its signature (before, any Windows program passed), the AppArmor profile must match electron-builder's rendered template (before, any content passed), and each file is accepted only on its own platform. The release also uploads its dependency verification record again, so the signing jobs no longer warn that it is missing.

## 2026-11-29 — Antigravity test databases fit Windows paths

- Maintainers: two tests put Antigravity's database below a long temp folder name, past the 260 characters Windows allows, so a landing that selected one failed its Windows check. Their temp folder names are shorter, and the Antigravity test helper now fails on every OS when its database path would not fit.

## 2026-11-29 — Two server test groups no longer fail on a busy machine

- Maintainers: the command-runner "Linux process identity" stop tests now wait for the stopped command's child to exit before checking what it wrote, since delivery of a stop can be recorded first.
- Maintainers: the steering tests share one `drainPastStop` wait for a stop the provider reports late, and the two that check nothing starts after Stop now wait for the stopped run to end. No product behavior changed.

## 2026-11-29 — Desktop updates are published again

- Desktop releases stopped publishing on 2026-11-28 at 23:17 UTC, so no update reached installed apps after that. The release's new signing check rejected files the Windows and Linux installers add themselves (`elevate.exe`, the AppArmor profile and the package-type marker), and would next have rejected the macOS app, whose `Info.plist` records a hash of the edited app archive. It now accepts exactly those changes, checking each one, so updates flow again on every platform; any other change after staging still fails the release.

## 2026-11-29 — Windows test checks use the test cache again, and the Windows-only test failures are fixed

- For people who work on T3.CodeShip: on Windows, `vp run check:changed` and `vp run test:cached` cache test groups again, so a rerun replays passed groups instead of running every one. They ran uncached since Vite+ 1.4's file tracker crashed Git for Windows' `sh`; Vite+ 1.8.0 fixed that.
- Tests that failed on every Windows run now pass or are skipped only where Windows cannot run them (a symlink without Developer Mode, a POSIX shell script).

## 2026-11-29 — Provider checks outside provider code stop growing

- Maintainers: a new lint rule, `t3code/no-provider-driver-branching`, reports code outside a provider's own files that branches on a driver kind such as `"codex"`. A per-file baseline holds the 246 existing checks and can only shrink, and `node scripts/lint-baseline.ts <rule>` rewrites a ratchet rule's baseline (it replaces `scripts/toast-source-baseline.ts`). [Provider constraints](internals/providers.md) lists where each kind of provider fact belongs.

## 2026-11-29 — Thread details items you turn on always show

- Usage limits, Machine load, Servers, Automations, Ask the agent, Git actions, Environment, Open in editor and Web assistants no longer disappear from the thread details card when it runs out of room. Turning more items on used to hide exactly those items; the card now scrolls instead.
- The card's item menu lists the workspace and Git controls in their own group, which says they appear once you open the summary line.

## 2026-11-29 — A Story's Tasks land as one linear stack

- The ship skill has a Stack section: one integrator chat lands a Story's Tasks as one linear stack, one commit and release-notes entry per Task, with children only committing, targeted tests between Tasks, one `check:changed` and landing at the end, and failed Tasks dropped and set back to New.
- A landing-turn test proves a three-commit stack rebases onto a main that moved and lands in order in one push.
- Landing tests that pause a git hook no longer fail on Windows when the hook's connection is reset as it exits.
- The landing finalize and hook-guard tests run on Windows again: their fixture repository now carries the Windows process-tree helper its scripts load there.

## 2026-11-29 — Per-day landing metrics report

- Maintainers: `node scripts/landing-metrics.ts` summarizes this clone's `t3-landing/landings.jsonl` per UTC day (attempts, landings, failed-check minutes and share, speculative reuse, and p50/p90 of `waitForTurn`, `preWaitCheck`, `underTurnCheck`, `windowsCheck` and `leaseHold`), with a name-free `--json` mode for fleet reports.

## 2026-11-29 — Top-level worktree chats start on the least-loaded linked machine

- `t3_thread_launch` with a `worktree` workspace strategy and no `environmentId` now starts the thread on the least-loaded reachable full-access linked machine that holds the project and offers its model (free check slots, not short on memory), as `delegate_task` already places worktree implementation delegates. The result names that machine in `environmentId`, a retry with the same `clientRequestId` goes back to it, and an explicit `environmentId`, a shared checkout, a local-only start (`startFromOrigin: false`), an unpushed `baseRef`, attachments, Auto accounts and work a link started stay as before. `create_threads` always shares the caller's checkout, so it keeps running here.

## 2026-11-29 — Repository cap no longer leaks past its limit

- Implementation threads in a worktree that sit idle between turns but are about to start again on their own (an open delegated task or command, a queued turn, background work, or a watched pull request) now count toward the limit.
- When an agent or a linked machine sends a message or attachments that wake an idle implementation thread, the send now checks for a free slot like a new launch and returns `repo_capacity_full` when the repository is full. Your own messages from the app are never held back.

## 2026-11-29 — Busy sidebar folders fold again

- An open sidebar folder lists its first 5 chats and folds the rest behind "Show more". Unread finished chats no longer stay listed past those 5, so a folder that collects scheduled runs, which all finish unread, no longer lists every chat. Chats that need you, are working or were woken from snooze still stay listed. Project cards on the Projects page fold the same way.

## 2026-11-29 — Structured multi-stage provider workflow requirements for brainstorms and reviews

- Added a provider-agnostic workflow contract (`ProviderWorkflowRequirements`) and evaluator for representing required rounds, named vs compatible participant targets, inline vs separate synthesis runs, and permitted fallbacks (dropping a seat, using a fallback target, or falling back to same-provider review), wired into `AccountRouting.usageBlock` without hard-coding provider pairs or seat counts.

## 2026-11-29 — Quiet parents say how much work they wait on

- A chat that is quiet but still waits on child chats or background tasks now reads "Waiting on N" in the sidebar and the mobile thread list. Narrow sidebar rows keep the count beside the dot.
- The Working filter and the Projects page now count a parent waiting on its children as working, as the Working shelf already did.
- A failed chat that still has child work running shows "Waiting on N" once you have seen the failure, instead of no status at all.

## 2026-11-29 — Desktop no longer runs out of memory after an agent closes a preview tab

- Fixed the desktop app crashing a minute or so after an agent closed a browser preview tab it was showing. When the page dropped its debugger connection while closing, the desktop reconnected it again and again, flooding the server with attach messages until the app ran out of memory. It now stops reconnecting a page that drops the connection more than three times in ten seconds, and a tab closed while reconnecting no longer stays connected.

## 2026-11-29 — Usable allowance and earliest credible provider recovery for Auto

- Auto routing now evaluates single-account usable allowance across every applicable plan window, runtime hold, and funding gate while deduplicating duplicate entitlement sightings across local, remote, and hub observations, and separates reported versus estimated earliest credible recovery times without relying on synthetic or non-restoring resets.

## 2026-11-29 — Links like `d:alert(1)` stay plain text on Windows

- On Windows, a chat link whose target starts with a single letter and a colon, such as `d:alert(1)`, is no longer turned into a file link to that drive. Only real file paths and `file:` links become file chips.

## 2026-11-29 — One row per scheduled task shared across machines

- The sidebar and the mobile thread list now show a scheduled task that runs on several machines as one row instead of one per machine. The row shows each machine's badge and an honest status: which machines are running or failing, "Blocked" when a policy stops a run, and "Check failing" when the task's check fails. Expand it on the web (chevron or Right Arrow) to see each machine's copy.
- The row's menu runs the task on one machine or all of them, pauses or resumes it on every machine, opens run history per machine, and unpins it everywhere with Undo.
- Scheduled folders in the sidebar remember whether they are collapsed, show how many tasks they hold and "Paused" when every task in them is paused, and offer Pause group and Resume group.
- A task shared to a new machine shows up where it shows on the machine that shared it, a machine that already has it keeps its own choice, and Settings says "Machines differ" instead of picking one machine's choice when copies disagree. Pinned tasks shared across machines now keep the order of the most recently moved copy.

## 2026-11-29 — Narrow `check:changed` runtime test fan-out for provably erased TypeScript edits

- Maintainers: `vp run check:changed` now proves when a modified TypeScript file changes only erased types (comparing `typescript-legacy` ASTs and emitted JavaScript CSTs while failing open on decorators, `const enum`, runtime namespaces, pragma comments, parse/transpile diagnostics, or any uncertainty) and skips runtime importer fan-out for those files while keeping affected typechecks, static checks, colocated tests, source-reading tests, type-assertion tests, dependency coverage, and the verified-tree push-gate receipt.

## 2026-11-29 — Clearer Background notices

- **Background notices** now keep ongoing notices at the top, mark the ones you had not seen as **New**, show an icon for each kind, and say how long a resolved one lasted.
- **Clear resolved** in **Background notices** hides finished notices; **Settings > Diagnostics > Recent notices** still counts them.

## 2026-11-29 — The per-repository chat limit holds when a linked machine answers slowly

- The limit of 4 implementation chats per repository across linked machines no longer lets extra chats start when a linked machine is slow to report its count. A reachable machine that misses one check keeps the count it last reported for up to 10 minutes instead of counting as 0.

## 2026-11-29 — Usage-limit alerts name the machine

- With more than one machine connected, usage-limit and provider-outage alerts in the sidebar, composer, toasts and notifications now name the machine whose accounts ran out, such as "Claude on Work PC usage limit · 7 threads stopped", since each machine switches only between its own accounts.

## 2026-11-29 — PDF previews reuse a shared worker and workspace PDF tests stay fast under load

- PDF previews now reuse a single `pdf.js` worker across document opens and auto-reloads (with automatic idle teardown and reset on load timeout), eliminating repeated worker cold starts when switching or editing PDFs.
- Maintainers: `AttachmentFilePreview.browser.test.tsx` now serves the raw `pdf.js` worker blob without Vite's inline source-map transform and splits the remaining multi-reload workspace PDF scenarios into focused cases so every PDF browser test stays well under the 30 s limit under load.

## 2026-11-29 — Pre-push Windows check:changed gate in landing-turn

- Maintainers: `landing-turn.cjs land` now pushes the rebased tree to a temporary `refs/heads/landing-win-check/*` ref, dispatches `.github/workflows/windows-check-fork.yml` (`workflow_dispatch` with `ref` and `base` inputs) alongside the local `check:changed`, waits for Windows to pass before pushing to `main`, refuses the push on failure, and deletes the temporary ref. The post-push `main` trigger stays as a backstop for pushes outside the turn.

## 2026-11-29 — Faster, fairer `check:changed` runs with slow-test reporting and Windows fixture safety

- Maintainers: `vp run check:changed` now stops pending and in-flight slow test and suite steps as soon as any fast static check (`format`, `lint`, `translations`, `knip`, `typecheck`, `release notes`, `unused patches`, `third-party licenses`, `graphql`, or `server loads`) fails or times out, while letting sibling static checks finish (`--landing` still stops all steps at the first failure).
- Maintainers: `check:changed` now orders waiting non-landing runs in FIFO order with SQLite-locked waiter markers (`ensureSqliteHeader`-initialized) so busy or late-arriving runs cannot starve older waiters while landing-turn priority still outranks normal runs.
- Maintainers: `check:changed` now reports passing Vitest cases whose duration exceeds 25% of their effective test timeout in the summary across both uncached and cached runs, and fixes Windows `EISDIR` on copied `node_modules/vite-plus` junctions in `scripts/check-changed.test.ts`.

## 2026-11-29 — Windows session-host shutdown and cross-platform test fixes

- Detached Windows session-host brokers now run from the system temp directory instead of holding a directory handle on the workspace folder, await child exit before closing the client connection, and remove their ready file prior to closing the client so workspace and temp directories can be deleted immediately after shutdown.
- For people who work on T3.CodeShip: fixed all 10 pre-existing Windows and race test failures across symlink tests (using unprivileged directory junctions via `linkDirectory` and gating file-only symlink cases on `symlinksSupported`), OpenCode path/Windows-job test mocks, Pi replay Windows job ownership, and async turn-interrupt queue promotion races in `SteeringCompletion.integration.test.ts`.

## 2026-11-29 — Isolated signing runner for desktop releases

- Maintainers: split `.github/workflows/release-desktop.yml` into separate `build`, `sign`, and `verify` jobs so signing credentials only exist on a fresh runner that installs packaging tools with `--ignore-scripts --frozen-lockfile`, never runs dependency install scripts, native builds, or packaged app binaries, and verifies every file in the signed app against the stage manifest (allowing only executable signature rewrites, code-signature/provisioning metadata, `app-update.yml`, and macOS signing flags in `app.asar` package metadata).

## 2026-11-29 — Warm test-cache rollover retention and Vite+ transient env exclusions

- Maintainers: raised `scripts/lib/staged-test-cache.ts`'s shared test-cache partition limit from 256 MiB to 1 GiB so a single full-repo `check:changed` run (~320–380 MiB) no longer overflows on creation, compacted active `task_fingerprints`-referenced and newest `cache_entries` rows (up to half the limit) into the next generation on rollover instead of wiping to an empty database, and skipped rewriting identical rows during unseeded concurrent publishes.
- Maintainers: excluded transient Vite+ shim and runner variables (`VP_RUN`, `VP_PATH_INJECTED_TOOLS`, `VP_CLI_BIN`, `VP_RAW_SUBCOMMAND`, `VP_USER_AGENT`, `VP_PACKAGE_NAME`, `VP_RUN_IPC_NAME`, `VP_RUN_NODE_CLIENT_PATH`, `VP_RUN_CONCURRENCY_LIMIT`, `VP_TOOL_RECURSION`, `VP_SHIM_TOOL`, `VP_EMIT_MILESTONES`, and `VP_RESOLVING_CONFIG_METADATA`) from `scripts/lib/cached-tests.ts`'s `VP_*` cache fingerprint so switching between `vp run` and direct `node` invocations no longer busts cached test groups.

## 2026-11-28 — Usage from scheduled runs, agent launches and linked machines is charged to the work that caused it

- Every scheduled run (fixed time, interval, one-time, webhook and **Run now**, in a new or a bound thread) now serves a demand of its own, so its model and token use count toward one piece of work. A retry of the same occurrence keeps that demand, and for a task shared to run on one machine, every machine names the same occurrence the same way.
- Threads that `t3_thread_launch` starts and messages `t3_thread_send` or `t3_thread_send_attachments` delivers from outside any thread now start a demand of their own. A call from another linked environment's agent carries that agent's demand, so a task it delegates, and the branch name generated for it, are charged to the work that asked for them, even when the launch is sent again after the parent moved on. A machine still on an older version starts its own demand there instead.
- A compaction that runs before a thread's prompt cache expires counts toward the work of the run it compacts, and the message `t3_worktree_handoff` queues to continue in the new worktree counts toward the run that handed off.

## 2026-11-28 — Open delegated tasks and commands stay visible after compaction

- When Claude or Codex compacts a thread's context, the post-compaction hook now restores the thread's open delegated tasks and `t3_command_run` commands (with `taskId`, `childThreadId`, and status, newest first and bounded, excluding finished tasks and subagent compactions) so the agent can inspect or cancel them instead of duplicating the work.

## 2026-11-28 — Release a completed family's shared checkout and recover build output

- A root chat can release its shared checkout once its subagents and side chats finish and their published results are verified as read. A follow-up from the family or a new fork recreates the checkout from the project's current base and restores the pull request base recorded at release, including its remote and exact branch name.
- Standard worktree setup records installed dependencies and environment links on macOS, Linux, and Windows. A finished chat can release its checkout when those files still match, preserving new build caches (including Astro generated data) and other ignored output in a private backup inspectable with `t3 thread backups <thread-id>`.
- Follow-ups show setup progress in the recreated checkout; interrupted setup can resume, and a failed configure step can retry with already-installed dependencies. CodeShip keeps checkouts with modified dependencies, in-place installs, or tracked metadata Git cannot restore (including macOS/Linux resource forks, extended attributes, ACLs, and Windows alternate data streams).
- A task you cancel, and any task of a chat you stop or archive, no longer keeps the checkout, while an unread finished task result keeps it until a completed run reads the published result. Cleanup rechecks the branch and commit before release, names the failing check or timeout when holding a checkout, and handles case-sensitive volumes and Windows NTFS short names safely.
- After a restart or interrupted removal, CodeShip verifies saved ignored files, installed dependencies, checkout absence, and Git registration before reopening or confirming release; if rollback encounters a checkout awaiting release recovery, it directs you to send a follow-up in the owning chat first.
- Creating several worktrees of one repository at once no longer fails intermittently with `failed to read .git/worktrees/…/commondir`; CodeShip repeats a checkout that Git refused while another worktree was still being registered.

## 2026-11-28 — check:changed fixture tests no longer time out under load

- For people who work on T3.CodeShip: the fixture projects in `scripts/check-changed.test.ts` ran their tests with vitest's 5-second default, so a fixture that clones a checkout timed out on a busy machine and failed the landing check. They now run under the outer test's timeout only.

## 2026-11-28 — Auto worker selection and linked task roles

- Auto takes account of the context a native worker needs when selecting its model and effort. Workers that need the full conversation inherit the coordinator’s settings.
- Linked tasks use the destination’s configured role model and check explicitly requested effort. A retry keeps the selection that started the task.

## 2026-11-28 — A test run started by a git hook no longer turns the checkout bare

- For people who work on T3.CodeShip: tests started from a git hook or `rebase --exec` inherited git's repository variables, such as `GIT_DIR`, so a test's own `git init` and `git config` changed the checkout instead of the test's folder. From a linked worktree that set `core.bare=true` and a test author in the shared `.git/config`, and new worktrees failed with "this operation must be run in a work tree". Tests now clear these variables before they start.

## 2026-11-28 — Upgrade Vite+ to 1.8.0 so Windows cached checks stop crashing Git Bash

- Maintainers: upgraded `vite-plus` from `1.4.0` to `1.8.0` (with `@voidzero-dev/vite-plus-core@8.3.8001` and `@vitest/browser-playwright@5.1.1`), picking up the `vite-task` / `fspy` Windows shared-memory fix so cached `check:changed` test runs no longer crash Git for Windows `sh.exe` with `MapViewOfFileEx 'shared.5' Win32 error 487`.

## 2026-11-28 — Test checks on Windows no longer fail every local git push

- On Windows, `vp run check:changed` and `vp run test:cached` failed every test that pushes to a local repository, for example 92 of the 119 tests in `GitManager.test.ts`, with `Could not read from remote repository`. Vite+'s file tracker, which a cached test group runs under, crashes Git for Windows' `sh`, and git runs a local push through `sh`. Test groups now run uncached on Windows, so a rerun there repeats every group. Other systems keep their cache. A check whose output goes to a log or pipe now passes `NO_COLOR` and drops an inherited `FORCE_COLOR`, so Windows logs no longer fill with color codes. A test there may take 180 s instead of 60 s, because a fixture test that runs whole checks now runs each of their test groups too. No change to the app.

## 2026-11-28 — Duration-weighted server test scheduling and faster server test runs

- Maintainers: `scripts/lib/cached-tests.ts` now assigns `apps/server` test files to parallel chains using duration-weighted Longest Processing Time (LPT) scheduling from `apps/server/src/testUtils/shardWeights.json`, keeping the slowest server test files off the same chain while preserving commands and cache keys.
- Maintainers: cut combined runtime of the 7 slowest `apps/server` test files by ~3x (442.7s → 142.5s across all 864 tests) via per-worker SQLite `:memory:` migration snapshot caching, event-driven scenario waits, in-memory checkpointing and scratch workspaces for non-git replay tests, pre-initialized git/worktree templates, in-process Claude settings worker resolution in `ClaudeAdapterV2.test.ts`, and immediate turn-interrupted completion in `SteeringCompletion.integration.test.ts`.

## 2026-11-28 — Explicit domain subpath exports for `@t3tools/contracts`

- Maintainers: `@t3tools/contracts` now exports each domain module as an explicit subpath (`@t3tools/contracts/<module>`), decouples shared leaf primitives (`settingsPrimitives`, `wsMethods`, `serverUpdate`), migrates shared packages, provider/source-control/secret-provider adapters, `infra/relay`, `scripts/mobile-behavior`, and all `apps/server` source and test files off the root barrel (zero root-barrel server imports, preserving `@t3tools/contracts` for backward compatibility), and enforces the boundary via a `vite.config.ts` `no-restricted-imports` lint rule so isolated contract edits no longer invalidate unrelated package and server test caches across rebases.

## 2026-11-28 — Remote landing defaults, self-host skipping, and `~/Projects/CodeShip` auto-discovery

- Maintainers: `landing-turn.cjs land` now auto-discovers `~/Projects/CodeShip` alongside `~/projects/CodeShip` on case-sensitive POSIX hosts, skips remote candidates matching the current machine (hostname, short hostname, or loopback) to land locally without SSH overhead, supports validated `t3.landingRemoteHost` and `t3.landingRemoteDir` Git config defaults (`--local` > `--remote` > env > Git config), and always passes `--local` to the remote lander so remote Git config cannot recurse.

## 2026-11-28 — Antigravity per-meter Auto failover and known-room account switching

- Antigravity Auto chats whose refused meter has no room on any Antigravity account now fail over on both send and the usage-limit recovery sweep—falling back to an available Antigravity Auto meter first, or continuing on another provider with room—while chats on meters with room stay put.
- Account switching and cross-provider failover in `AccountRouting` are now gated on whether CodeShip knows an account's per-model room (via live usage windows, active refusals, or native failover support) rather than only a static driver allow-list.

## 2026-11-28 — Scheduled tasks support declarative Auto routing constraints and central delivery manifest onboarding

- Scheduled tasks (`schedule_task`, `list_scheduled_tasks`, SQLite persistence, and shared-task sync) now accept optional `routingConstraints` (`capabilityTier`, `minTier`, `excludeVendorFamily`) and forward them into Auto account routing, usage-block admission, and thread launch—enforcing tier floors, excluding specified vendor families, degrading gracefully with `degradedReason` when no dissimilar provider has quota, and staying fully backward compatible when omitted.
- Maintainers: added a root `project.agent.yaml` manifest (`version: 1`, `extends: active`) onboarding CodeShip to the generic delivery engine.

## 2026-11-28 — Harder landing worktree locks, dynamic pre-turn check budgets, and faster landing script tests

- Maintainers: pre-turn and speculative `landing-turn.cjs` checks now receive a dynamic `CHECK_CHANGED_TEST_STEP_MAX` budget scaled to the landing turn cap (`10800s`, or explicit caller `CHECK_CHANGED_TEST_STEP_MAX` / `CHECK_CHANGED_TIMEOUT`) instead of falling back to `3600s`, while under-turn checks stay capped at the remaining lease budget.
- Maintainers: active local and remote landings now guard their worktree with `<git-dir>/t3-landing-active.json`, `.vite-hooks/pre-commit`, `.vite-hooks/pre-rebase`, and `.vite-hooks/reference-transaction` (with stale-lock auto-cleanup, exclusive lock acquisition, and an internal token for the lander's own rebase and post-remote sync while keeping `git worktree add`, `pack-refs`, and `gc` working), and waiting landers abort immediately on worktree `HEAD` drift instead of waiting for the turn.
- Maintainers: split the heaviest `.github/scripts/landing-turn.*.test.cjs` suites, fixed a speculative-check test deadlock, replaced wall-clock stalls with deterministic signals, and tightened `process-tree.cjs` exit polling so `node --test .github/scripts/*.test.cjs` runs more than 2× faster.

## 2026-11-28 — Hardened `check:changed` slot locking, pass caching, and launcher tests

- Maintainers: `check:changed` budget slots, landing markers, and staged test-cache partition locks now treat transient `SQLITE_NOTADB` (26) as contended instead of failing, initialize 0-byte SQLite lock files with a committed header page on first acquisition, and warn once with a recovery hint if a slot stays unreadable across polls.
- Maintainers: `check:changed` now excludes Astro's derived `.astro/` folder (including `.astro/*.d.ts`) from `ignoredInputs` and reports offending paths when generated files invalidate pass caching; removing unused `"composite": true` from `scripts/tsconfig.json` and `oxlint-plugin-t3code/tsconfig.json` stops `tsc --noEmit` from emitting `tsconfig.tsbuildinfo` and busting Vite+ `typecheck` caching.
- Maintainers: `scripts/check-changed.test.ts` launcher and checkout-Git rerun tests now use `pool: "threads"`, hardlink/`COPYFILE_FICLONE` package copies in `checkout()`, `--concurrency 8` for the two-worker worktree cache-reuse run, and a lightweight `cachedGroupFixture` for direct `run-cached-test-group` cases.

## 2026-11-28 — Safer process cleanup on macOS and Linux

- Stopping a command or agent session now keeps its process group number reserved through cleanup on supported hosts. This prevents a late stop from reaching a different program that inherited the same number. Claude also cleans up its MCP servers when the CLI exits or CodeShip shuts down.
- Background commands and OpenCode servers can retain their group across a CodeShip restart. If a process-spawner worker stops unexpectedly after losing its holder, its unheld group can keep running. Recovery of older OpenCode records without a holder still relies on a process identity check.
- The holder adds about 2.2 ms to a command start on macOS and 0.5 ms on Linux in the measured workloads.

## 2026-11-28 — Chats move to another provider when every account of theirs is out of usage

- With **Switch to another account, else resume when the limit resets** on, an Auto chat can continue on another provider when its own provider runs out of plan usage, even if the provider is holding an active turn. The chat shows the original provider's plan reset and the new provider, account and model. Queued messages follow the move, and the chat stays there when the original provider has room again. If all eligible providers are out, the chat waits for the earliest reset it can use.
- Chats pinned to an account or provider, and delegates told to use a provider, stay put. Their composer (web, desktop and mobile) says every account of the provider is out of usage, names the first reset, lists the accounts that can run now and offers **Continue on** each one, which switches the chat and resumes its queue. The same notice shows before you send.
- Prepaid credits are spent only when no provider has plan usage left. With the same setting on, new chats, and Auto chats at their next message or when resumed, move to another provider's account with plan usage left before they spend an account's prepaid credits. A chat pinned to the account still runs on its credits.

## 2026-11-28 — Antigravity turns fail fast and retry once when a model request stalls

- Antigravity turns now watch for awake stream progress and abort a stalled model request after 10 minutes of silence instead of waiting ~55 minutes for a backend 502.
- The adapter retries the stalled request once within the same turn, fails with a retryable `model_request_stalled` transport failure if the retry also stalls, and reports partial token usage collected before the stall.

## 2026-11-28 — Antigravity quota checks support signed-in Gemini Enterprise profiles

- Antigravity subscription quota probes and staged sign-in profiles now check `acp_business_token.json` for Gemini Enterprise (`oauth-business`) accounts instead of hardcoding `acp_token.json`, while continuing to avoid interactive sign-in when a profile is signed out.

## 2026-11-28 — Read-only guest links isolate connected tools

- On supported Macs, guests can search and read files on Claude threads with a verified personal Pro or Max login. The guest turn runs with shell commands, connected tools, plugins, and hooks disabled. Choose **Wait for me** on other hosts or providers to review each guest message. A read-only turn keeps its restrictions after the link closes.

## 2026-11-28 — Antigravity Usage > Limits loads reliably and deduplicates accounts

- Antigravity quota checks now run one at a time with a 90-second launch budget and never cache failed probes for 5 minutes, so refreshing multiple Antigravity accounts no longer times out into an empty **Usage > Limits** panel.
- Antigravity 1.5.2's `Five Hour Limit Remaining` bucket is now recognized as a 5-hour session window, and **Usage > Limits** deduplicates the same Google account across linked environments again.

## 2026-11-28 — Auto mode and account failover now include Antigravity

- When every Claude and Codex account is out of usage, new Auto mode chats can fail over to Antigravity (choosing Gemini 4 Neon with headroom before falling back to Antigravity's Claude Opus pool), and Antigravity now participates in multi-account failover, Auto primary provider selection, Settings Auto model defaults, and signed-out login recovery.

## 2026-11-28 — Per-repository cap of 4 concurrent implementation threads across linked machines

- Automated launches (`delegate_task`, `create_threads`, `t3_thread_launch`, and due scheduled tasks) now enforce a fleet-wide cap of 4 concurrent active or landing implementation threads per repository (overridable via `T3CODE_REPO_IMPLEMENTATION_CAP`), counting local and reachable linked environments without double-counting repository alias keys and failing open on unreachable or older peers.
- User-requested chats, manual **Run now** triggers, `plan` mode, scratch launches, non-implementation roles (`review`, `research`, `design`), idempotent retries, and explicit `capExemption` (`"broken_main"` or `"incident"`) requests bypass the cap; deferred scheduled occurrences quietly retry once a slot opens.

## 2026-11-28 — Use expiring Claude API credits

- Claude accounts can spend subscriber API grants through the Agent SDK with a key kept in the secret store, linked to the plan that grants them.
- Account routing spends plan windows and API credits in expiry order, before banked resets or extra usage. Spent credit waits for the next billing cycle or a successful credit check.
- Usage shows each Claude plan's API grant, cycle spend, estimated remaining credit, expiry and claim steps for unlinked plans.

## 2026-11-28 — One notice per cause when a machine, provider or usage limit stops several threads

- When a machine goes offline, a provider is down, or a usage limit stops several threads, the web and desktop sidebar, the thread's notice and the pop-up name the cause once with the number of threads it holds, for example **VPS offline · 7 threads waiting**, with a link to Machines, Usage or Providers.
- The incident clears by itself when the cause recovers, and **Background notices** notes **Recovered**.

## 2026-11-28 — Live machine capacity telemetry and least-loaded placement for worktree implementation delegates

- `orchestrator_capabilities` now includes an optional `capacity` snapshot (`loadAverage1m`, `cpuCores`, `loadPerCore`, `activeThreads`, `activeLandingCommands`, `checkSlots`, `freeCheckSlots`, `availableMemoryBytes`, `totalMemoryBytes`, `memoryShort`, and `activeImplementationThreadsByRepo`), remaining backward- and forward-compatible with older linked peers.
- Unpinned `delegate_task` calls with `isolation: "worktree"` and `role: "implementation"` now probe reachable full-access linked environments in parallel and place the child on the least-loaded eligible machine that has the repository and requested provider, while keeping explicit `target.environmentId`/`target.projectId` pins, shared-checkout work, unpushed local `HEAD` commits, non-implementation roles, and peer-originated work local.

## 2026-11-28 — Optional remote landing over SSH with load-aware host selection

- Maintainers: `landing-turn.cjs land` now supports `--remote <host[,host2,...]>` / `T3_LANDING_REMOTE_HOST` (plus `--remote-dir <path>` / `T3_LANDING_REMOTE_DIR` and `--local` to override) to offload landings to the least-loaded reachable SSH host (`load1 / cpus`) via a temporary staging ref (`refs/heads/landing-staging/<id>`) and temporary remote worktree without touching the remote host's main checkout. If no candidate host is reachable, it falls back cleanly to local landing; once remote execution starts, check failures, conflicts, and disconnects fail closed without launching a duplicate local lander, and the staging ref is always cleaned up.

## 2026-11-28 — Agents check unmerged work before saying a chat can settle

- Asked whether a chat can settle, agents now check the same thing the Settle button warns about: commits in the chat's worktree that are not on the default branch, and uncommitted files. Work that is only filed or scheduled no longer counts as done.

## 2026-11-28 — Landing telemetry records inner `check:changed` slot-wait time

- Maintainers: `vp run check:changed` now tracks cumulative time spent stalled with zero budget slots held while waiting on other runs (`slotWaitMs`), logs it in live summary output without baking it into the pass cache, and emits it to `CHECK_CHANGED_METRICS_FILE` when set (clearing the variable from child processes).
- Maintainers: `landing-turn.cjs` passes a temporary metrics file to each `check:changed` run and accumulates reported wait times into `phases.checkSlotWait` in `t3-landing/landings.jsonl` alongside `localSlotWait`.

## 2026-11-28 — Reserve accounts for interactive chats only

- Added **Allow background runs** in **Settings → Providers** so you can mark a provider instance as **Interactive only** (`allowBackground: false`). Background work—scheduled tasks, Auto background routing, limit failover, idle compaction, final review, and delegated subagents—never consumes a reserved account, even when all other accounts hit usage limits, while interactive chats can still select and run on it normally.

## 2026-11-28 — Agents see the usage reset decision for each limit

- `orchestrator_capabilities` with `usage: true` now marks each meter with `rateLimit`: true for a rate-limit window, false for a spending cap such as Claude's monthly spend or Codex's monthly credit limit, which a usage reset does not refill.
- Each Claude and Codex account now also lists `resetDecisions`: what the usage reset rule calls for on each limit, first the account's own and then each model-scoped meter at 100%. Each says whether to run, wait or claim a banked reset, why, and until when. The rule decides with the server's maximum wait, as of the moment the answer is given, whether or not usage resets are redeemed automatically, so an agent no longer works the rule out itself.

## 2026-11-28 — Background commands no longer stall or leak log writers on macOS

- Background commands on macOS (`t3_command_run`) could deadlock when a single write exceeded 8 KiB and leave finished `__command-log` helper processes running because Node's `process.stdin` uses `kqueue` on the output FIFO. The log writer now reads its FIFO with blocking `readSync` on a dedicated file descriptor, so large outputs complete and helper processes exit cleanly.

## 2026-11-28 — Fewer pop-ups: repeats count up and background notices wait in the sidebar

- Slow requests, machines that answered again, legacy thread migration and clone progress now go to **Background notices** at the top of the sidebar on web and desktop instead of popping up.
- A pop-up that repeats from the same place within a minute shows a count instead of stacking.
- **Settings > Diagnostics > Recent notices** shows which parts of the app raised the most notices, and how many were clicked, closed or timed out.

## 2026-11-28 — `check:changed` runs server tests in parallel chains with RAM-backed temp dirs

- Maintainers: `vp run check:changed` now splits `apps/server` test groups across up to four independent serial chains when the machine's concurrency budget allows, without invalidating cached test passes when the chain count changes.
- On Linux, `check:changed` places its test step temp directory on `/dev/shm` when writable, executable, and with at least 2 GiB free (using `/tmp` on POSIX when `os.tmpdir()` is long, and falling back to the system temp directory elsewhere), and isolates each running test group in its own short `g-*` `TMPDIR` subdirectory outside Git's trace2 temp folder.

## 2026-11-28 — Run loop guard and thrash circuit breaker

- Automated, delegated, maintenance, and interactive runs now enforce configurable per-role turn and tool-call caps alongside a 3-identical-error thrash circuit breaker, aborting stuck loops with a structured reason instead of burning quota.

## 2026-11-28 — Depth-one landing pipeline pre-checks the next queued change

- Maintainers: `landing-turn.cjs` now pipelines the first queued lander behind the current turn holder: before running under-turn work (`finalize`, under-turn checks, or awaiting an in-flight speculative pre-check), the holder atomically publishes its candidate commit to `refs/heads/landing-lease/candidate` (cleaned up on push, release, or lapsed-lease takeover), and the next waiter in line speculatively rebases and pre-checks a private copy against that candidate. When the holder lands that exact commit and the rebased tree matches, the waiter skips `underTurnCheck` and pushes straight to `main`, logging `speculativeReused` and `phases.speculativeCheck` in `landings.jsonl`.

## 2026-11-28 — Declarative capability tiers and provider dissimilarity for Auto delegations

- `delegate_task` in Auto mode accepts an optional `routing` object (`capabilityTier`, `minTier`, `excludeVendorFamily`) so agents can ask for `fast`, `standard`, `deep`, or `frontier` capability tiers, enforce a minimum reasoning floor across prompt lengths, and steer delegations away from an excluded vendor family (such as `anthropic`, `openai`, `google`, or `xai`).
- When all dissimilar providers lack quota or availability, Auto routing falls back to an eligible provider and reports `degradedReason: "no-dissimilar-provider-available"` instead of failing the delegation. Concrete `target` model pins remain unaffected.

## 2026-11-28 — Zero-LLM upstream drift radar and i18n parity gate

- Maintainers: added `scripts/upstream-drift-radar.mjs` (deterministic `git merge-tree --write-tree` with legacy fallback, security advisory scan, and optional isolated worktree verification) and `scripts/i18n-diff-gate.mjs` (zero-LLM locale key parity check) as `--needs-run` run conditions for scheduled maintenance tasks.
- Maintainers: updated `machine-config.json` to retire the weekly dependency upgrade task, stagger fixed schedules onto prime minutes (`:07`, `:17`, `:23`), order shared tasks VPS-first (`Zoro-VPS` → `Zoro-PC` → `MacBook-Pro-Andrii`), and add 3-provider `fallbackModelSelections` (Claude, Codex, Antigravity) to every recurring task.

## 2026-11-28 — Calm preset in Appearance

- **Settings → Appearance** and the command palette now include a **Calm preset** action (**Apply Calm** / **Apply Calm preset**) that switches to compact spacing, Essentials thread details, folding older finished turns, and calm status colors in one step on web and desktop, and compact spacing plus calm status colors on mobile.
- Applying the preset leaves notification settings untouched, lists each setting it changed, and offers **Undo** (inline in Settings, in the confirmation toast on web and desktop, and as **Undo Calm preset** in the mobile command palette) to restore your prior values.

## 2026-11-27 — Update drain barrier, pre-staging, and clean turn-boundary updates

- Automatic updates now download and preflight the new CodeShip release while chats continue running, then enter a drain barrier before activating so no new turns, scheduled runs, or idle wakes start during handoff.
- Manual updates from the sidebar, Settings, and the outdated-host banner now drain active work and answering turns cleanly at a turn boundary before restarting, holding new starts until the restart finishes or the user cancels.
- New turns, background completions, and asynchronous delegations that arrive during a drain stay queued and start automatically if the drain is canceled or right after the restarted server boots, while approvals and `wait` delegations on active turns continue uninterrupted.

## 2026-11-27 — Stalled threads stand out

- A working thread whose agent has sent nothing for 10 minutes reads **Stalled** in the thread list, its activity line and its Details status, with the time since its last event. The next event clears it, and Claude tools that report progress, such as a long build, keep it from stalling.
- A stalled thread you started waits in **Needs you** and counts on the Threads badge; stalled agent-started and scheduled threads stay with their agents. The Needs you filter lists every stalled thread. Web, desktop, and mobile show the same state.
- **Settings → Threads → Mark stalled threads** (under Recovery on mobile) changes the limit (2 to 240 minutes) or turns it off.

## 2026-11-27 — Codex turns keep running through planned server updates

- A running Codex turn keeps going in its app-server process during a planned update. The new server takes that process over and finishes the same run, with no continuation prompt and no lost context. An approval Codex asked while no server was attached can be answered.
- Every thread whose turn shares that app server is taken over too. Output is neither repeated nor lost: the old server stores everything it read, including an unfinished paragraph, before it lets the process go, and the new server replays exactly the rest.
- An answer given just before the update reaches Codex before the old server lets the process go, and is never asked again. An approval still waiting keeps its id, so it can be answered after the update.
- If the process cannot be taken over (an answer could not be delivered or its output stored in time, a thread on it was not running a turn, it exited, its output was cut, or adoption failed), the old process is stopped and every thread on it continues as after any restart. Claude and ACP agents still restart and continue; they do not survive an update.
- Each Codex session costs one extra background process, its session host.
- MCP credentials survive only for threads whose process was taken over and stop working if the MCP endpoint moved.

## 2026-11-27 — Antigravity quota holds wait for their reset

- When Antigravity refuses a turn because a quota ran out, T3.CodeShip holds only the models on that quota (Claude and GPT, Gemini, or Gemini Argon) until the reset Google reports. Work on another quota of the same account no longer ends the hold early, so a waiting chat is no longer resumed every few minutes only to be refused again.

## 2026-11-27 — Pin thread system instructions across server updates

- Resumed Claude and Antigravity chats keep the system instructions stored when their native session started, so a release that only rewords those instructions no longer invalidates their provider prompt cache. A chat rebuilds its instructions when its MCP or device-tool availability changes, or when a release bumps the instruction epoch. Codex chats are unchanged: Codex adds T3's context after the conversation so far, and only when it changes, so its cache already survives an update.

## 2026-11-27 — At most one marker per sidebar row

- Sidebar thread rows on web, desktop, and mobile now show at most one marker at a time, chosen by priority (**Needs you** > **Failed** > **PR state** > **Machine offline**, then draft, queued, terminal, scheduled, pinned, machine, project, tags, color, notifications, and provider). Any additional markers move to the row's hover card in the same priority order.
- Rows grouped inside a machine folder no longer repeat the machine badge, and rows inside a project folder no longer repeat the project badge.

## 2026-11-27 — Agent browser tabs no longer run without their profile's sign-ins unnoticed

- When the desktop app was slow to show an agent's browser tab, the tab ran in the host's headless browser for good, without the sign-ins of the desktop app's browser profile, and nothing told the agent. Now the server waits up to a minute while the desktop app keeps its window rendering, and if the tab still does not show, opening it fails so the agent can try again. A tab closed while it waits, or after the desktop app let it go, closes at once, and a server that lost its link to the desktop app opens tabs headless without waiting. An agent acting on a tab the desktop app stopped showing is told so before its request times out, and the tab closes if the desktop app does not show it again within a minute; opening its live view starts the same wait.
- `preview_open`, `preview_status` and `preview_evaluate` now say when a tab runs headless: their results carry `headless: true` and a note that the tab lacks the desktop profile's sign-ins. `t3_preview_list` already showed `headless`.
- One tab still loading no longer holds up the setup of every other tab in the desktop app, and a tab waiting for the desktop app no longer delays closing or resizing other tabs. A tab you open that the desktop app never shows leaves the list instead of staying there with no page, and a server that quits or loses its link while it waits no longer leaves the desktop window rendering in the background. A change to a tab's size, zoom or color scheme that fails, or arrives while an agent closes the tab, no longer stops the tab's later changes from applying, and making the same change again now applies it.
- When the server lets go of a tab in the desktop app, or the server quits or loses its link, the tab no longer keeps what the agent's browser had set: new frames and workers no longer stay paused, PDF pages no longer hang, the file picker opens again, and a download you start asks where to save it instead of going to a folder of the server's. A viewer that closes without stopping its stream no longer leaves the tab streaming, and one viewer stopping no longer stops another viewer's or a recording's stream.

## 2026-11-27 — Two badges on the side rail

- The side rail shows at most two counts. **Threads** counts what needs you, now including money decisions in Manual steps. Every failure (providers, MCP servers, failing or conflicting pull requests, failed scheduled runs, unreadable Manual steps) moves into one **Problems** icon that appears only while something has failed. Click it to list each one and open the page that fixes it.
- Pull requests with requested changes no longer badge the rail; they still show on the Pull requests page.

## 2026-11-27 — Quieter composer controls and meters

- The model picker is now the composer's one run chip, at every width. It names the permission mode only when it differs from your default, and its popover holds model, effort and permissions together. **Full access** and a thread that runs on another machine always show on the chip, with an icon. `mod+shift+a` opens the popover on **Permissions**.
- The context window joins the chat header only above 75%, and the sidebar's **Usage** button shows a meter only once your tightest limit has 25% or less left.

## 2026-11-27 — Landings reuse warm checkouts without piling up on one machine

- Maintainers: `landing-turn.cjs` now reuses a bounded pool of warm detached checkouts in the user's cache folder (capped by the machine's check budget, at most two) and installs with `vp i --frozen-lockfile --prefer-offline`, so packages missing from the offline store are fetched and `node_modules` and Vite+ caches stay warm across landings.
- Maintainers: concurrent pre-turn landings now wait in a local FIFO queue for a warm checkout instead of spawning unbounded overflow checkouts, rebase in place onto fresh `origin/main` if main moved while waiting, and record `localSlotWait` separately in `landings.jsonl`. Only the turn holder overflows to a transient checkout (stopping active child processes before cleanup), and slots left dirty by a killed holder or a failed install rebuild cleanly.

## 2026-11-27 — `check:changed` reuses test passes across commits in smaller groups

- Maintainers: `vp run check:changed` now shares its staged test cache across commits with the same install instead of starting cold on every commit or rebase. Groups whose Git commands read this checkout's repository, tracked through `GIT_TRACE2_PERF`, still key on `HEAD` and rerun on every commit; all other groups replay whenever their read files and tree state still match.
- Test groups in `check:changed` are now hash-chunked to at most 8 files each instead of 32, keeping individual cache entries smaller and avoiding unnecessary reruns when an unrelated test file changes.

## 2026-11-27 — Landing checks tolerate concurrent marker probes on Windows

- On Windows, `check:changed` runs under a landing turn no longer fail with `EPERM` when removing their `landing-wait-*.sqlite` marker file while another `check:changed` run probes it, and marker probes ignore SQLite sidecar files.

## 2026-11-27 — Calm status colors

- Status colors are calm by default on web, desktop and mobile. Working, Waiting, Done and other healthy statuses show in gray, each with its own icon. Only what needs you keeps color: amber when you need to answer and red when something failed. On web and desktop, status dots differ by shape: solid for running, hollow for waiting, square for done and a diamond for a ready plan.
- On web and desktop, the calm look stops the pulsing status dots, the shimmer on running tools and the sweep across live rows, and shows a still "live" mark instead. It also removes nested borders from code blocks and the sidebar rail, keeps chat paragraphs to a readable line length, gives badges one height and shape, and rests secondary icon buttons quieter until you point at or focus them. Each calm status color meets WCAG AA contrast in every built-in theme, light and dark, on lists, the sidebar, the command palette and their hovered and selected rows, including Android system colors, and resting icons stay at 3:1.
- Choose **Settings → Appearance → Status colors → Vivid** to bring back a color for every status and the previous look. The choice syncs with the shared appearance profile.

## 2026-11-27 — Each setting picks its own machine or project

- Settings no longer has a project and machine bar at the top of every page. A setting whose value can differ between machines or projects has a scope button on its own row that picks where that one setting applies, and settings search marks such results **Per machine**, **One machine** or **Per project**.
- A setting that needs a newer server, such as Auto mode or Final review, says when the chosen machine can't use it, and its scope button offers a machine that can, instead of the setting disappearing.
- **Guest links**, **Allow linked environments** and **Follow shared settings** in Machines & access can now be set for one machine as well as for all of them.
- **Device sources** in Integrations and the **Version Control** providers in Source control & worktrees show one machine at a time, picked with their scope button, instead of a merged view of every machine.

## 2026-11-27 — Antigravity no longer drops a workflow skill into your project

- On Antigravity 1.5.2, a session or delegate no longer writes `skills/system/run-workflow/SKILL.md` into the project folder, where it could be committed with your work. T3.CodeShip keeps Antigravity's `run_workflow` tool off on every runtime from 1.4.2 on; delete a copy an earlier session left behind.

## 2026-11-27 — Antigravity reviews on Claude Opus when Gemini runs out

- When every Antigravity account has used up its Gemini quota, Auto mode's cross-provider review runs on Antigravity's Claude Opus on an account whose separate Claude/GPT-OSS quota has room, instead of offering no Antigravity reviewer. Gemini 4 Neon on any account with room still comes first.

## 2026-11-27 — The calmer UI stays calm

- Maintainers: a new UI feature now claims an existing slot or removes something. `docs/internals/web-ui.md` names the slots (thread notices, sidebar row status, thread details, the rail and the composer controls), and a test caps how many thread details show by default, how many rail items there are and how many composer controls show at rest, so raising a cap is a visible, reviewed change.

## 2026-11-27 — The global Git config check test no longer downloads a Node runtime

- Maintainers: the `check:changed` test that runs a check with an empty home folder keeps your Vite+ data and cache folders, so it no longer downloads a Node runtime on every run and takes seconds instead of minutes.

## 2026-11-27 — Background commands capture their output again on macOS and Linux

- Agent commands run in the background (tests, builds, landings) failed at once with "CodeShip could not capture command output" in the packaged CLI and app, because the output writer could not read its input there. They run and report their output again.

## 2026-11-27 — The weekly dependency upgrade runs while Codex is out of usage

- Maintainers: the "CodeShip: weekly dependency upgrade" scheduled task now lists only its own provider (Claude) in `delegate_providers`. Listing Codex made CodeShip skip every run while all Codex accounts were out of usage, although the task only needs a second reviewer from any provider that has usage. Machines pick up the change with `schedule_task` and `delegateProviders`, as `machine-config.mjs check` reports.

## 2026-11-27 — Each landing leaves a timing record

- Maintainers: every `landing-turn.cjs land` run, failed ones included, appends one JSON line to `t3-landing/landings.jsonl` in the clone's common Git folder with its outcome, the stage it ended in and its per-phase timings, so slow or failing landings can be measured.

## 2026-11-27 — Claude chats no longer fail after a background task's report

- A Claude chat that waited on its own background command no longer fails with "Claude did not return a verifiable report for the awaited native tasks." when Claude writes the report in the same turn as the command's completion notice.

## 2026-11-27 — Thread details start closed, with the essentials in the header

- The Details column now starts closed on web and desktop, and opening or closing it with **Details** holds for every thread. A new thread keeps its column open to choose its machine and branch. Needs you keeps its place at the foot of the column either way.
- While the column is closed, the chat header shows the thread in one line, such as "Mac · feat/auth · +142 −18 · PR #88". Failing checks and context use above 60% join it, with an icon above 80%. Select it to open the details over the chat; focus stays inside and Esc closes them.
- The details card shows seven essential rows by default. Right-click it, or use **Settings → Chat & diffs → Thread details**, to pick the **Essentials**, **Review** or **Debug** preset. Rows you turned on or off yourself keep your choice.

## 2026-11-27 — Faster landing-turn tests and release-notes-only changes

- Maintainers: the landing-turn tests now run as six files in parallel, so their `node --test` step takes about a minute instead of five, within the check budget's free slots. A new lint rule keeps each `.github/scripts` test file under 1,500 lines.
- A change to `docs/release-notes.md` no longer marks the web app affected, so `vp run check:changed` and CI skip the web and scripts typechecks it never needed.

## 2026-11-27 — Provider status and quota warnings read the same everywhere

- Quota bars turn amber at 25% left and red at 10% left in the thread details, the sidebar and the mobile usage screen alike, and the home-screen widgets turn red at the same 10%.
- Settings, the model picker and the thread now agree on a provider's status. A provider that is signed out, missing or unavailable no longer shows as ready in Settings, and the picker names the same problem Settings does.
- A provider problem in a thread now appears in the thread's one notice slot, beside the thread's other notices, instead of a separate banner. Antigravity API-key and Agent Platform warnings that Settings flags now show there too.

## 2026-11-27 — Register material for assignment-isolated reviews

- The new `t3_review_assignment` MCP tool registers files for an assignment-isolated review and returns a handle the server picks; pass it to `delegate_task` with `isolation: { type: "assignment", handle }`. The files are copied when you register them (up to 256 files and 8 MiB per assignment), so later edits do not change what the reviewer reads, and `task_status` read receipts carry each file's size and SHA-256. `revoke` ends the handle.
- Only the thread that registered a handle can review with it or revoke it. Registering needs Full access and default mode; revoking works in any mode. A review whose assignment is revoked or replaced while Claude starts is refused before inference.
- Assignment-isolated reviews now start on Claude Code 2.1.332. That version no longer lists its built-in tools, so every review was refused before inference; the check now reads which kinds of context Claude reports loading, and still refuses a session with built-in tools, skills, instruction files, subagents, MCP server instructions, deferred tools or anything it does not recognize.

## 2026-11-27 — Landing checks stop at the first failure and keep the machine

- Maintainers: under main's landing turn, `vp run check:changed` now stops at the first failing step or test group instead of finishing every other step, so a failed landing releases the turn sooner. Runs outside the landing turn still report every failure.
- The landing run keeps its check-budget priority for its whole run, so other worktrees' checks start no new step until it ends; a crashed landing still blocks nobody.

## 2026-11-27 — One-shot usage and cross-thread work carry the demand they serve

- One-shot text generation on Claude and Codex now reports measured token counts (input, cache read, cache write, and output) into the local `text_generation_usage` ledger, keeping unreported counts as `NULL` and recording an unknown row when a started call times out or is interrupted.
- Titles, branch names, commit messages, PR descriptions, delegated command and remote tasks, and cross-thread agent messages now carry the demand id of the active run they serve, leaving calls with no known demand in the visible unattributed bucket. Cross-thread agent sends using `auto` or `steer` delivery can now steer an active run on the same demand while queueing behind a different demand.

## 2026-11-27 — Auto mode matches model and reasoning effort to request complexity

- New **Auto** threads start on a faster model (such as Sonnet or GPT-6.2 Sol) at low effort for short lookups, utility slash commands, and tiny mechanical edits, then upgrade monotonically to the configured coordinator model when a deeper request arrives.
- Started **Auto** threads never downgrade models mid-thread (keeping prompt caches warm), adjust reasoning effort per turn based on request complexity, and keep their running model and options across server continuations and wakes.
- Auto coordinator instructions match delegated effort to task complexity and skip independent review only for trivial, low-risk edits.

## 2026-11-27 — Assignment-isolated reviews on Claude

- `delegate_task` with `isolation: { type: "assignment", handle }` now starts a Claude review that can only read the material its registered assignment allows. The session has no built-in tools, settings files, plugins, skills, hooks or other MCP servers, and it runs in an empty folder outside every checkout.
- Before the first prompt reaches the model, CodeShip asks Claude what it loaded and records the run, account digest, model, effort, tools, servers and prompt digest. A session that reports anything extra ends before inference, and the turn fails as not retryable.
- Codex, `auto: true`, remote environments, other projects, non-default runtime or interaction modes, attachments, auto mode and ultracode are refused before any model runs. A restricted review takes no steering.

## 2026-11-27 — One-shot text generation keeps one usage row per accepted call

- Titles, branch names, commit messages, PR text, review guides and manual-step reviews now leave one usage record per provider call the provider accepted, kept in the local database with its driver, account, operation, demand, outcome and the provider error. A request that fails before it is sent leaves no record, an accepted Cursor request that returns an invalid reply leaves one with unknown token counts, and measured counts (including zero) are kept as reported.

## 2026-11-27 — Released worktrees reopen after a rebased or archived landing

- A chat whose worktree was released after its branch landed by rebase or squash, or whose unlanded work was kept under an archive ref, reopens on the project's current base again instead of failing every turn with "could not fast-forward the released branch". If no saved ref holds the branch's work any more, the worktree reopens at that work instead of moving the branch.

## 2026-11-27 — Stop repeated usage-limit resumes after zero progress

- When a thread resumes from a usage limit via a banked reset and immediately hits a usage limit again on the same account and model without making progress, CodeShip stops retrying that account automatically instead of looping.

## 2026-11-27 — Landing turns establish the final queued SHA before finalization

- Maintainers: `landing-turn.cjs land` now accepts a post-rebase finalization hook (`--finalize <command>` or programmatic `finalize`) that runs under the landing turn once the final candidate SHA and base are fixed, before changed-file checks and push. If the candidate commit or remote `main` drifts after finalization, the lander aborts without attempting a push and releases its lease.

## 2026-11-27 — Cleaner timelines after automatic usage-limit recovery

- Automatic server continuations after account failover or usage-limit recovery now render as compact dividers ("Switched account & continued" or "Resumed automatically") instead of user chat bubbles in the web and desktop chat timeline, and superseded usage-limit errors and recovery banners collapse automatically once a continuation run starts or completes.

## 2026-11-27 — Tighter wake-up measurement bounds in wake-usage

- The daily repeated-wake measurement report (`scripts/wake-usage.mjs`) now isolates overlapping prior turns using turn-item evidence, detects complete or end-of-file post-completion log reads, and accounts for usage-limit failed turns in start evidence and top-five chat ranking while keeping its conservative decision bounds.

## 2026-11-27 — Cursor text generation exposes accepted requests

- The Cursor adapter reports when the SDK accepts a request, including requests that later return an invalid title. Setup failures produce no dispatch signal.

## 2026-11-27 — Headroom-aware account routing and soft-drain avoidance

- New Auto threads and usage-limit failovers now avoid soft-draining accounts and spread across healthy accounts by remaining quota headroom (preferring accounts with a live usage reading over unread ones, and breaking ties by soonest weekly reset and then saved account order), while scheduled runs still spend expiring weekly quota first and plan usage / MCP sign-in precedence remain unchanged. Active threads, explicit named launches, and delegated tasks on a healthy parent account stay sticky to preserve prompt caches unless hard-limited or outranked on plan/MCP precedence.

## 2026-11-27 — Auto mode uses every Antigravity account's per-model quota

- Auto mode's delegation roster honors per-model quota windows: an Antigravity account out of Claude or GPT-OSS quota still offers its Gemini models, and each model is listed once, on the first account in failover order with room for it, so Claude stays routable through a second Antigravity account. The paired Claude/Codex provider comes first, and providers share the roster evenly, with unused shares going to the rest.
- When the paired provider cannot review, Auto mode takes the cross-provider review from the next available provider: its saved Auto model, else its default model, or, for Antigravity's placeholder default, its frontier model at xhigh (Gemini 4 Neon).
- The brief stays under Codex's 4,000-byte limit with many accounts: trailing account sections give way to an `orchestrator_capabilities` pointer, and the review instructions are kept. The bundled model manifest includes Antigravity's current Gemini, Claude and GPT-OSS models.

## 2026-11-27 — Settings drops pages and rows that only pointed elsewhere

- Old settings links such as `/settings/about`, `/settings/access`, `/settings/worktrees` and `/settings/storage` still open the page their settings moved to, now without an empty page of their own behind them. A settings link to a page that does not exist shows Page not found instead of an empty thread.
- Providers & models no longer has a Background activity row that only linked to Maintenance & about, and Source control & worktrees no longer has a Worktree cleanup row that only linked there. Both settings stay in Maintenance & about.
- Chat & diffs no longer has a second Diff layout picker. The stacked/split toggle in the diff panel toolbar sets it, and searching for Diff layout in Settings explains where to find it.
- Help text names today's settings pages: Machines & access for pairing codes, T3 Connect and the WSL backend; Maintenance & about for Update track; Keybindings for the send shortcut; and Source control & worktrees for opening pull requests in T3.CodeShip.

## 2026-11-27 — Reliable macOS fork release recovery and SEA import guard

- Fixed macOS release recovery so runner-timeout cancellations retry immediately instead of being skipped, while manually cancelled builds do not respawn themselves.
- Recovery and scheduled catch-up jobs now fetch `fork-release.cjs` directly via `gh api` instead of failing on `.repos` submodule gitlinks during `actions/checkout`.
- Added a test guard blocking runtime ESM imports of external CLI dependencies in `apps/server/src` so single-executable builds stay protected.

## 2026-11-27 — Turn folds say what the turn did

- A folded turn's summary row counts its tool calls and changed files beside its duration, such as "Worked for 8m · 14 tools · 6 files". Failed tool calls show as "2 failed" in the error color. Web, desktop, and mobile show the same text.
- **Fold finished work** in **Settings → Chat & diffs** chooses which finished turns fold: **Always**, **Older turns** (the default, every turn before your latest prompt), or **Never**. The turn still running never folds.
- The **New since your last visit** line says what changed while you were away, such as "2 turns · finished · PR #88 opened", on web, desktop, and mobile. On web and desktop, a dot on the conversation minimap marks where it sits.

## 2026-11-27 — Triage the Needs you box by keyboard

- With a row in the Needs you box focused, `J`/`K` or the arrows move, `A` approves, `D` declines, `L` defers, `E` settles, `Enter` opens and `Esc` returns to the chat. Settling offers Undo for 8 seconds, and Settings → Keybindings lists the keys.
- **Finished, not seen** lists threads you started that finished since your last visit, with **Settle all**; they don't count toward the badges. Mobile shows the same section on the thread list.
- After at least 15 minutes away, **While you were away** sums up what finished or recovered on its own while you were gone, and what needs you now, until you choose **Caught up**.

## 2026-11-27 — Background command wakeups strip ANSI and cap success output

- Completed `t3_command_run` wakeups strip ANSI escape codes and collapse carriage-return progress updates in the injected `Last output:` tail while keeping raw output intact in the on-disk log file.
- Clean exit-0 wakeups cap the injected tail to 1,536 characters, while failures, timeouts, lost runs, and unreadable exit statuses keep up to 4,096 characters of stripped diagnostic output.

## 2026-11-27 — Saved usage stays bounded over long histories

- Usage's saved scan cache no longer grows without limit. It forgets deleted or expired transcripts about six months after it last read them, and drops other peers' records of a transcript once those records pass the 92-day window. Two CodeShip instances that share a data folder now save the same usage whichever order they read each other's saves in, at any time.

## 2026-11-27 — Thread title generation skips retries on non-retryable provider errors

- Initial thread title generation no longer retries usage-limit, rate-limit, authentication, or disabled-provider errors, avoiding redundant provider spawns when a retry cannot succeed.

## 2026-11-27 — Isolated temp directories and stale temp cleanup in check:changed

- `vp run check:changed` now gives each test step its own scoped `TMPDIR`/`TEMP`/`TMP` directory that is removed after the child process exits, keeps temp paths out of the test cache key, and opportunistically sweeps `check:changed` temp folders older than 24 hours.

## 2026-11-27 — Capture what annoys you in the app

- Press Mod+Shift+. to save a UI annoyance with an optional note. The capture records the page, the components under the pointer, the visible notices and panels, and the window size, theme and density. The desktop app can also attach a screenshot of the window. Captures stay on your device.
- The app counts clicks on nav rail destinations, thread details controls and composer controls, and stores only the counts.
- Settings > Diagnostics > UI feedback lists the captures and the counters, exports them as Markdown, and clears them. An optional evening reminder asks what annoyed you that day.
- A weekly CodeShip task on the MacBook groups the week's captures and files the biggest groups as work items.

## 2026-11-27 — Transparent in-run usage-limit failover and headroom helpers

- When a provider session or thread start refuses immediately with a usage limit and automatic failover is enabled, turns now transparently switch to another eligible account (up to two alternates), durably record refused accounts across retries and restarts without emitting a visible error item, preserve concurrent thread edits, and fall back cleanly to the original account's usage-limit error if no alternate can carry the conversation.
- Added shared soft-drain and quota headroom helper utilities (`softDrainingUsageWindow`, `accountHeadroomPercent`, and `compareAccountsByHeadroom`) in `@t3tools/shared` for upcoming headroom-aware account routing.

## 2026-11-27 — One notice above the composer at a time

- A thread shows its most urgent notice in a single line above the composer instead of stacking every notice. What stops sending comes first, then what needs you, failures, usage-limit recovery and information; equally urgent notices show the newest first.
- A **+N** button names the most urgent notice it hides and lists the rest, each with its own actions. Screen readers announce only the notice in front, and only notices that block sending, need you or failed are coloured.

## 2026-11-27 — Claude turns survive a slow settings read

- When a busy machine delays the worker that reads another Claude account's settings past its 30-second deadline, CodeShip reads them once more. If that read also runs out of time, the turn is retried as one whose message was never sent, instead of failing with "Claude's settings could not be resolved (account-worker: timeout)".

## 2026-11-26 — Updates from T3 Code

- The Issues page brings issues from configured trackers into one list. You can narrow it by project or status.
- Chat timestamps follow system time-zone changes while the app is open. Scheduled times update when you change zones, too.
- Pair existing linked environments again after upgrading. Renewed links now keep access to the threads they started, and unlinking a machine revokes its renewed credentials.

## 2026-11-26 — Faster checks for test-cache regressions

- The environment-variable tests now run the cached test group directly. They still verify the value each test receives after an environment change, without running unrelated checks for each variable.
- The cross-worktree cache reuse test now passes each checkout path as `PWD`, so it passes under Windows PowerShell where `PWD` is unset and verifies that a different `PWD` does not invalidate cached passes.

## 2026-11-26 — Windows commands recover from launcher timeouts

- Windows command launches allow two minutes for PowerShell and WMI. Slow startup and identity checks leave cancellation, deadlines and other commands' completion delivery responsive. A launch whose command host ends early fails at once. POSIX and Windows cancellation close the start gate before an unstarted command can execute, including during restart recovery, and then stop any wrapper or job host the launch left running.
- A launcher failure returns a task ID and reports the outcome through normal task completion. Unreadable evidence stays under reconciliation across server restarts. A deadline reports while cleanup remains pending, even when stopping the command fails. A command whose exit status cannot be read is still stopped at its deadline or cancellation, and its result says why the status could not be read. `task_cancel` waits up to 15 seconds for the command to stop, then its result says what happened: the command was stopped, its cleanup is still pending, or it was cancelled before it started. The result includes the cancel's reason. `t3_command_run` requires a `clientRequestId`, so a retried call gets the command it started instead of running it again.
- Windows keeps each new command and provider process family in an operating-system Job Object, including descendants whose parents exit. Commands survive server restarts; stopping verifies the recorded child's identity and job membership so a reused job name cannot target another process family. Provider streams finish when the child closes them. A process whose job host never reports it fails to start, and the host is stopped. A Windows command keeps running across a server restart when the clock changes after it starts. A command started by an older version is stopped, with the processes it started, when its live process started in the millisecond it recorded. Any of those processes CodeShip cannot stop keep its cleanup pending, and its result names them. One CodeShip cannot identify keeps running, and its deadline or cancellation result says so. A command, or the Git that starts it, runs from a folder whose name contains `%` or `!` as written instead of failing to find its path. When an ACP agent's connection ends, closing its session waits for the agent's processes to stop, so they no longer hold its working folder open after the session closes. When a provider session's close outlasts its 30-second deadline, server shutdown still waits up to 30 seconds for it, so the session's processes no longer outlive the server.
- Agents see every description written for a CodeShip tool's parameters, such as which linked environment or project a task runs in, which device, terminal or thread a call acts on, and what a webhook schedule's prompt can use. `create_threads` no longer offers a `target` environment or project it ignored: its threads run in this checkout.
- For people who work on T3.CodeShip: the lint rule `t3code/no-wow64-binary-path` refuses a string that names a 32-bit Windows binary location: `SysWOW64`, `Program Files (x86)` or the `Microsoft.NET` `Framework` directory. A process started from one runs under WOW64, and the file tracing of cached `vp run` tasks hangs on it.

## 2026-11-26 — Multi-provider support across Auto mode, usage, and mobile

- Auto mode now discovers and labels every enabled provider for delegated work and independent reviews instead of assuming only Claude and Codex.
- Usage limits, `orchestrator_capabilities`, and the mobile subscription widget now include every enabled provider that reports subscription usage, and an exhausted account-wide weekly window suppresses its session window across all providers.
- Native session lookup, provider ordering, custom model placeholders, multiple-account notes, terminal home-path expansion (`GROK_HOME`, `PI_CODING_AGENT_DIR`), and telemetry now cover all built-in providers (`codex`, `claudeAgent`, `cursor`, `grok`, `opencode`, `antigravity`, `muse`, `pi`, `fx`, and `acpRegistry`).

## 2026-11-26 — Antigravity extra-high effort pricing and quota probe crash handling

- Antigravity usage pricing now resolves `-xhigh` and `-minimal` effort model slugs to their base model rate.
- When the Antigravity quota probe runtime exits before announcing commands, the probe now fails immediately instead of waiting for the 30-second timeout.

## 2026-11-26 — Single-executable server builds load Zod via createRequire

- Fixed `build-exe` in fork releases by loading the external `zod` runtime dependency lazily through `createRequire` in `ClaudeAdapterV2` instead of a static ESM import.

## 2026-11-26 — Windows command cleanup respects reused process IDs

- When CodeShip detects that another process has taken a command's PID, it remembers that process's start time so cleanup can spare its children even after it has exited.

## 2026-11-26 — Restoring a transcript preserves usage history

- When an older Claude, Pi, or Muse transcript replaces a newer copy, Usage keeps identifiable records missing from the restored file for 92 days. Records shared by both copies count once, including after a restart.

## 2026-11-26 — Landing waiters stagger polls and report unconfirmed release

- Waiting landers stagger their polls and reuse lease metadata until origin advertises a different lease commit, reducing redundant Git fetches.
- When a fallback lease release cannot be confirmed after retries, `landing-turn.cjs` and `upstream-sync.ts` report `releaseConfirmed: false`, still print any landed commit, and exit nonzero.

## 2026-11-26 — Finished subagent threads settle only on the result they delivered

- A subagent thread now settles on its parent's result only if that result is still the one delivered, even when the parent writes a new task or revises the result in the same instant or while the settle is committing.

## 2026-11-26 — Large command logs retain their final output

- Commands started on macOS and Linux keep a bounded log with their latest output, including the last lines written while CodeShip is restarting.

## 2026-11-26 — Start a fix chat from a Monitoring weak point

- Select **Fix root cause** in the Monitoring overview or a chat’s findings on web, desktop, or mobile. The new chat opens in the affected project with the finding and examples. From the overview it uses the current filters, chooses the machine and project with the most time lost, and includes up to 20 affected chats. Retrying after a lost response reopens the same chat.

## 2026-11-26 — Worktrees use the remote’s default branch

- New worktrees can use the remote’s default branch even in a single-branch clone. With fetching turned off, local repositories with an unconventional default branch can start from their checked-out branch or detached commit. When a remote omits its default, CodeShip uses an advertised main or master branch.

## 2026-11-26 — GPT-6.2 in managed Codex and automatic provider updates

- CodeShip upgrades its managed Codex CLI to 0.172.0 on macOS, Windows and Linux. Accounts with access to GPT-6.2 Astra or Sol can select them for chats and delegated tasks. The model picker shows the required update on older Codex installations.
- Automatic provider updates now check hourly while CodeShip runs. Managed Codex and Antigravity can install compatible stable releases between app updates.
- The managed Antigravity 1.5.2 update keeps quota reporting and MP4 input for Gemini on macOS and Linux.
- CodeShip can now update native stable-channel fx installations on macOS and Linux.

## 2026-11-26 — Assignment-restricted reviews

- Delegation accepts an assignment isolation request and explicitly refuses it before starting a child. The current Claude and Codex adapters cannot verify all inputs and tools before inference.

## 2026-11-26 — Jump to starred messages from the chat minimap

- On web and desktop, the minimap marks starred prompts and replies in loaded history. Select a marker to revisit its message.

## 2026-11-26 — Usage-limit stops replay from their recorded decisions

- Each usage-limit stop with recorded decisions now replays as recovered, failed attempt, pinned, exhausted or unknown, from the evidence saved when it was decided. The server database keeps this for usage reports to read; nothing in the app shows it yet. A retry counts as a recovery only when it ran the stop's own request and completed, and as a failed attempt only when that attempt ran and failed. A stop with no recorded evidence, or with evidence that cannot decide it, stays unknown. Lost tokens are never estimated from measured usage.

## 2026-11-26 — Delegated worktrees fetch from the matched repository first

- A linked machine now tries the Git remote that matched the parent repository first when fetching a worktree commit. It can still fetch the exact commit through a tag or another configured remote.

## 2026-11-26 — Claude delegates can wait for native background work

- When a Claude delegate needs the result of a background shell or Monitor, it can keep its run open until it has a final reply for its parent. A restart tells the chat which awaited work stopped. Dev servers and watchers can still be left running.
- Claude reports a startup error if it cannot connect to the configured CodeShip tools before the first prompt.

## 2026-11-26 — The ACP idle-error test waits for the late subagent event

- Maintainers: after observing the failed turn, the test tells the mock agent to complete its subagent and waits for that completion event. This keeps the test reliable on busy machines.

## 2026-11-26 — More accurate CPU waits for background commands

- On Linux, commands can start while lower-priority threads use the CPUs. Work at a command’s own priority still counts when a process mixes thread priorities or its workers exit between readings.
- A command queued during substantial niced CPU activity now reports the total niced share and how much was excluded from its busy reading.

## 2026-11-26 — A landing that stops frees main within minutes

- A landing that crashes or whose machine sleeps now frees main within about 10 minutes instead of 3 hours: the lander renews its turn every few minutes while it rebases, checks and pushes, and a lander that lost its turn stops its checks, with every process they started, and pushes nothing. Main moves only in the push that gives back the lander's own lease, so a lander that never learned it lost its turn cannot move main. A waiting landing waits as long as the queue keeps moving.
- A push to main whose answer was lost counts as landed when main holds it, also once other landings moved main on. A waiting lander whose clock runs ahead no longer takes the lease of a holder that still renews it, also near the end of a turn.
- A sleep is no time a waiting lander watched a lease, so a landing waiting on the same Mac as the landing that holds the turn leaves that turn alone when the Mac wakes.
- The checks of a lost turn end with every process they started, also one whose parent already exited, and they end when the lander itself dies.

## 2026-11-26 — Claude settings failures in server logs

- When Claude settings resolution fails, the server log records which step failed and the failure category without exposing settings contents or raw SDK errors.

## 2026-11-26 — Delegated reviews stop after three rounds per change

- A chat counts the review tasks it delegates. Each review result says its round, such as "Review round 2 of 3 in this chat", and reviewers started in parallel share a round. A fourth review round of the same change is refused with a reason that quotes the review rule: a third round that still finds blocking defects means the change needs re-planning or splitting. Once it is re-planned or split, the agent passes `newReviewPart` with one line saying how, and that review starts round 1 of a new part. The count lives with the chat, so it survives compaction and restarts.

## 2026-11-26 — Event-log compaction skips unchanged history

- The server’s six-hour event-log compaction revisits older chat state only when a new event can supersede it. On an unchanged database, the pass reads no event payloads. The first upgrade builds the indexes for these lookups once.

## 2026-11-26 — Provider usage shows what was measured

- Usage includes Antigravity conversations from the default managed profile and attributes token counts to the model named in the matching generation record.
- Antigravity reads remaining subscription quota from the signed-in runtime’s built-in `/usage` command. Older readings from Google's internal endpoints are discarded.
- Web, desktop, and mobile show **Unpriced** when none of the usage in a total has a known price. A known zero rate still shows $0.00, and mixed totals include the priced records.
- Android opens the workspace and Usage again with either thread-list density selected.

## 2026-11-26 — Longer server traces and a scheduled launch log

- The local trace retains slow and failed SQLite queries and drops routine successful ones. Larger trace backups make the oldest available span easier to find in `trace summary`.
- Scheduled tasks record launch steps and skip reasons in `logs/scheduled-task-launches.ndjson`, including chat creation, prompt dispatch, and worktree provisioning.

## 2026-11-26 — Changed-file tests recover from Mac sleep

- When a Mac sleeps during the test step of `vp run check:changed`, failed and unfinished test groups get one more attempt. Completed groups keep their results, and failures while the Mac stays awake still fail the check.

## 2026-11-26 — Fork macOS builds recover when GitHub gives them no runner

- When GitHub gives a fork release no macOS runner, the build now requests another attempt as soon as GitHub reports the failure. Previously, Macs could stay on an older release for hours while the build waited for scheduled recovery.

## 2026-11-26 — Shared client code is checked for untranslated text

- Text that web and mobile both show from the shared client package is now checked by the translation lint, so English that skips the translator is caught before it ships. Two labels it found, the working-agents count read by screen readers and the fallback workflow title, are now translated.

## 2026-11-26 — More precise provider quota readings

- Usage updates now keep the time each quota window was observed. A new short-window reading leaves the weekly reading’s timestamp intact. Agents reading usage through MCP can distinguish separate Antigravity pools and see which models a limit applies to.
- Reaching a spending cap leaves included plan allowance available. When models have separate quotas, exhausting one model’s pool leaves the others available.
- Codex usage and reset credits now follow the signed-in workspace, including when two workspaces share an email. A delayed update from a previous session can no longer replace the current workspace’s balance.

## 2026-11-25 — Landers wait for their Windows check

- Maintainers: after landing, the ship skill and the upstream sync run `node .github/scripts/windows-check.cjs <commit>`. It waits for that commit's `check:changed` run on Windows and exits 3 with its failing steps and test lines when it does not pass. It also exits 3, with an `unreadable` result and its reason, when GitHub does not show the run or the check cannot run: an unknown commit, a tree git cannot read, or an `origin` that pushes to several GitHub repositories. A Windows-only failure therefore reaches the chat that landed it.
- The check waits out both of GitHub's rate limits, including a secondary limit that names no wait. It sends no request once its time limit has passed, for example after the machine sleeps.
- The Windows check may run for 6 hours, so a large push that selects every test file finishes instead of failing at 1 hour with no failing test.
- An attachment preview browser test no longer fails on Windows when it restores the source row in a million-line file. Its tolerance now allows for Chromium rounding the scroll position to whole pixels.
- Web browser tests run with the en-US locale on every machine. They no longer fail where the system formats numbers differently, such as `1 000` for `1,000`.
- A `check:changed` test that gives a second worktree its own install no longer fails on Windows. Its copy keeps linked packages as links, where Node's copy had turned each into a full folder.

## 2026-11-25 — Tests that link folders run on Windows without Developer Mode

- Maintainers: server tests that link a folder make a junction on Windows, which needs no special rights, and the few that need a real file symlink skip where the machine cannot make one. Before, on a Windows machine without Developer Mode, about twenty storage cleanup, settings, review, session scanner and uninstall tests failed before checking anything. The `check:changed` worktree reuse test also links its packages again in each checkout, because Windows copies a junction as a folder.

## 2026-11-25 — The metadata smoke test answers its child first and fails on a broken reply

- For people who work on T3.CodeShip: the Codex metadata smoke test (`docs/operations/codex-metadata/smoke.py`) now answers the spawned child agent before it sends the parent its last reply. `codex exec` exits when the parent's turn ends and does not wait for the child, so a child reply sent after that hit a closed connection. On Linux, WSL included, the test then printed a `BrokenPipeError` traceback and still passed.
- The test now fails, with the error, when its stand-in model cannot answer a request or the child reply misses its 15-second deadline. Before, a crashed handler only printed a traceback, and the test could still report that it verified the child's metadata scope.
- Changing this test invalidates the metadata package cache for each platform. A cold build takes about one to two hours per runner. Later releases can reuse the cached package.

## 2026-11-25 — Antigravity 1.4.5 is no longer marked incompatible

- Settings no longer marks the managed Antigravity runtime, 1.4.5, as incompatible or offers an update it cannot install. T3.CodeShip checked T3 Code's provider compatibility rules against its own release number, such as 2026.1125.11, so it took on a rule meant for T3 Code 0.1.10 and later, which needs Antigravity 1.5. Each release now keeps the T3 Code version it is built from and checks the rules against that version.
- Support for Antigravity 1.5 comes once T3.CodeShip takes in the T3 Code release that adds it.

## 2026-11-25 — Star messages you want to revisit

- Star prompts and replies to bookmark them across devices. Jump back from **Outline → Starred** or the command palette on web and desktop, or from the star in the thread header on mobile. Repeated jumps cycle through starred messages in conversation order. You can also unstar a message directly from either list.
- A message loses its star when it is rolled back or sent back to the queue.

## 2026-11-25 — Worktree removal names Git's failed status check

- When removing a worktree fails because Git could not start `git status` in it, the error now shows Git's line as "fatal: failed to run 'git status' on '…': …", with the path and Git's reason hidden. Before, it showed "(message withheld)".
- Refreshing a pull request's checkout, and starting a thread on a commit only a remote has, can fetch into refs of their own, which they delete afterwards. Each such fetch now also deletes the refs an earlier one left more than an hour before, when a restart cut it or its delete failed. Before, those refs stayed and kept the fetched objects on disk.

## 2026-11-25 — Usage follows secret setting changes and keeps newer reads

- Changing a secret environment value of a provider instance, such as an API key, now refreshes Usage on every connected client. Clients only ever see such a value hidden, so before they kept showing figures read with the old value. The server now sends clients a key it derives from its settings with a secret of its own, which changes with the value but does not reveal it.
- Two Usage requests with the same settings share one read of the transcripts even when the settings list their fields in a different order.
- When Usage works out the speed tier of an earlier turn, it no longer counts the corrected figures as a new read of the transcript. A later read of the same transcript by another T3.CodeShip process sharing the saved usage now wins, so the turns it found are no longer dropped.

## 2026-11-25 — Identify provider wake events

- Background wake records now retain provider event identities, whether the provider actually started the wake, and the parent run that first acknowledged a delegated result, so usage reports can trace repeated deliveries.

## 2026-11-25 — CodeShip's own scheduled tasks share one group

- For people who work on T3.CodeShip: the project's three scheduled tasks (the weekly sync from T3 Code, the weekly dependency upgrade and the translation check) are now declared in the group "CodeShip maintenance" in `machine-config.json`. Their chats share one sidebar folder, and the group pauses and resumes them together. The machine check reports a copy that sits in another group.

## 2026-11-25 — Guest links can last longer and run read-only

- When you create a guest link, choose how long it works: 1 hour, 1 day, 7 days, or 30 days. New links last 1 day, and the guest's sign-in lasts as long as the link.
- A new **Read-only** access level runs the guest's messages straight away, one at a time, without waiting for you, while the agent cannot change files. Every turn on that thread runs read-only and never asks for approval until you stop sharing, a run that started read-only stays read-only, and the agent cannot use T3.CodeShip's own tools there. It works with Codex, Claude, Grok, Antigravity, and fx. **Wait for me** keeps today's behaviour: you send or dismiss each message.
- Web and mobile show the access level and the link's expiry, and the share bar marks a read-only link.

## 2026-11-25 — Low-priority load no longer holds every command waiting for CPU

- `t3_command_run` no longer counts niced (low-priority) CPU time as saturation. A deliberately niced load, such as a flake soak, kept every new command queued for hours even though a normal-priority command takes the CPU ahead of it. On Linux, niced work at or above a command's own priority, such as other commands of this server, still counts, so commands cannot overcommit the machine. A command that waits for CPU now says how much of the load is low-priority work that gives way.

## 2026-11-25 — Pull request checks no longer crowd out your Azure CLI

- T3.CodeShip now runs at most two Azure CLI (`az`) commands at a time, including the checks it makes when it starts. Before, its pull request lookups could keep eight running at once, so your own `az` commands on the same machine slowed to a crawl.
- A branch with no pull request is asked about again after a push, or after a wait that grows from five minutes to a day. Viewing the thread still checks it at once.
- After a restart, T3.CodeShip only checks finished threads from the last day for a pull request opened since, instead of every finished thread. Each turn's end makes one check fewer.

## 2026-11-25 — Usage saves only what changed

- After a refresh, Usage saves only the transcripts that changed instead of rewriting everything it remembers, which could be tens of megabytes on each refresh. It merges those saves into one file from time to time, a part at a time, so the app stays responsive while it does.
- Two T3.CodeShip servers that share a state folder, such as the desktop app and `npx t3`, no longer rewrite each other's saved usage on every refresh.
- A transcript whose usage has expired no longer leaves its session names in later saves.

## 2026-11-25 — A stuck transcript or saved-usage disk no longer holds up Usage

- When one transcript sits on a disk that stops answering, the refresh that first meets it still waits up to 5 minutes, and every later refresh answers on time with the other transcripts' figures. Usage marks that source as partial and keeps counting what it had already read from the stuck file. Before, every later refresh waited behind it.
- When saved usage takes more than 20 seconds to load, for example from a stuck network disk, Usage answers with what it has and notes that saved usage has not finished loading. The note clears once the load finishes.
- A transcript that cannot be read is now logged as an error with its path and the reason, once until it reads again. A transcript on a disk that stopped answering is logged again with the real error once the disk returns one.
- A transcript deleted while Usage reads it no longer marks the source as partial.

## 2026-11-25 — Replay usage-limit recovery receipts

- Groundwork for usage-limit recovery accounting: a retry counts as a recovery only when it completes for the same stopped run, request and selected account, and only a failed retry counts as a failed recovery. Lost tokens stay unknown. Nothing in the app reports this yet.

## 2026-11-25 — Record usage-limit routing decisions

- Usage-limit stops now retain opaque account choices, exclusion reasons and the account selected when a continuation starts.

## 2026-11-25 — A slow `--version` on a busy machine no longer takes a provider offline

- When a provider CLI does not answer `--version` in time, for example on a machine short of memory, T3.CodeShip now checks the account with the version that CLI last reported instead of marking the provider unable to run. Before, a busy machine could make Claude report "installed but failed to run. Timed out while running command." and leave the account unavailable for up to an hour, even though the CLI worked. This applies to Claude, Grok, fx, Muse Code, Pi and OpenCode.
- The version is remembered across restarts, so the first check after T3.CodeShip starts on a busy machine is covered too. A provider that has never reported a version still says that `--version` timed out. Pi, whose model discovery may fail without stopping it, shows a warning instead of ready when neither `pi --version` nor discovery answered.

## 2026-11-25 — check:changed no longer discards passing tests in a new worktree

- For people who work on T3.CodeShip: `vp run check:changed` now writes the mobile app's generated modules before it starts its checks. In a new worktree, such as the one each landing uses, knip used to write them while the tests ran, and the run reported `FAIL test` with every test passing.
- When test results are discarded because their inputs changed during the run, the summary now names each changed input under the test step, such as a file path, HEAD or the install.

## 2026-11-25 — Codex metadata requests read the repository on Ubuntu 23.10 and later

- On Ubuntu 23.10 and later, AppArmor kept the bundled Codex metadata runtime from starting its read-only sandbox, so generated titles, commit messages and other text were written without reading the repository. `sudo t3 browser setup` now also installs an AppArmor profile that allows that sandbox, and the server log names the exact command when the profile is missing.

## 2026-11-25 — Deleting a transcript no longer shrinks past usage early

- Usage keeps the saved figures of a deleted transcript for 92 days after T3.CodeShip first finds it gone. Before, they expired 92 days after the file's last write, so deleting an old transcript could drop its usage from a past window within days. If the file comes back, it counts as a live transcript again.
- Usage keeps refreshing on schedule after the system clock is set back, by a time sync or by hand. Before, its short waits between refreshes ran on the clock and could last until the clock caught up again.

## 2026-11-25 — Cursor account usage stays readable through a dashboard blip

- A network error, a server error or a slow answer from the Cursor dashboard no longer marks Cursor account usage as unavailable. T3.CodeShip keeps the last result, logs why the check failed (such as a refused connection), and tries again later. Only a rejected or missing Cursor login turns it off.
- When cursor.com turns down a Cursor login by sending it to the sign-in page, account usage now asks you to sign in to Cursor again instead of reporting a failed request.
- Cursor's status no longer waits up to 10 seconds on the account-history check. That check runs after the status is published and updates it when the answer changes.

## 2026-11-25 — Usage never shows partial or older totals as current

- While one environment is still loading a new period, the Usage page keeps the last complete view and marks it as previous usage, even after you switch period twice. Before, it could show one environment's partial totals as if they were the whole period. Once every environment has answered, previous usage no longer says it is updating.
- When one environment fails while Past 24 hours refreshes, the totals no longer jump back to an older minute.
- A disconnected environment no longer holds the page on the previous period. The page shows the new period and names the environment that is not connected, and stays on it when the environment reconnects.
- A period shortcut pressed while previous usage is shown leaves keyboard focus on the control you were on. Model rows, the breakdown switch and Set price stay focusable and do nothing while previous usage is shown. Refresh also keeps keyboard focus while it runs.
- Enable Cursor usage and ChatGPT's Manage usage stay available while previous usage is shown, because they act on the environment rather than on the figures.

## 2026-11-25 — Codex metadata runtime builds pass on Linux and Windows

- The Linux metadata runtime is built on Ubuntu 24.04. Ubuntu 22.04's musl 1.2.2 linked a CLI that crashed on start. The build now stops early on an older musl and names the failing check when the built CLI does not start.
- The Windows release check now reads its test repository through the read-only sandbox. It had used a Python temporary folder that grants access only to the folder's owner, which the sandbox cannot use. Real checkouts were not affected.

## 2026-11-25 — A tool call a failed run left open no longer holds automatic updates

- When T3.CodeShip has to stop a chat's provider itself, because it could not record the turn's output or found the turn still running when the next message started, it now also closes the tool calls that turn had open. Before, such a call stayed "running" for ever, and an automatic update waited on it as background work until the server restarted.
- While an update waits on background work, its log line is written once each time that work changes instead of about once a second.

## 2026-11-25 — Scheduled runs report blocked work as failed

- A scheduled run's agent can now report how its occurrence ended. If a required step could not be done, the run shows as failed in the schedule's history and status instead of succeeded. A run with nothing to do stays successful, and the first report of a run is final.

## 2026-11-25 — Landings finish on a Mac left alone

- A landing keeps a Mac from idle-sleeping until it ends, so checks no longer time out while a Mac on battery sleeps.
- A landing no longer stops on a conflict in the agent tool-text size budget when main added tool text too.

## 2026-11-25 — A Mac's sleep no longer times out checks or landings

- For people who work on T3.CodeShip: `vp run check:changed` now counts its step and Git time limits in time the machine is awake. Before, a Mac that slept during a run came back to find healthy steps killed as `TIMEOUT`.
- A landing's fetch or push of `main` that ran out of time because the Mac slept now runs again instead of ending the landing.
- The short Git and Node version reads of a check or a push now run once more when they time out, so one the Mac slept under no longer fails the check.

## 2026-11-25 — Restore Codex metadata packaging for releases

- Linux, Windows and macOS release builds now fetch the Codex metadata build files from the exact release commit. An unrelated vendored Git submodule had stopped packaging before the runtime could be built.

## 2026-11-25 — A landing that gives up on a stalled remote stops what Git started

- When a fetch or push to the remote runs past its time limit, the landing script now stops Git's transport too, such as an SSH connection or a credential helper, instead of leaving it running.
- Two landing tests that failed in the fork's Windows check pass there again.

## 2026-11-25 — Windows tests no longer report a pass they skipped

- Maintainers: four server tests that cannot run on Windows now report a skip there instead of a pass, and the `no-platform-early-return-in-tests` lint rule also catches an early return on `HostProcess.isWindows`. It no longer reports a return that ends only a hook, finalizer, helper or iteration callback, or a check that does not depend on the host platform.

## 2026-11-25 — Bound the database of finished chats

- After a day idle, settled and archived chats keep only the latest state of each message, step and turn, so their history stops growing the database. Their content and timeline stay the same. The freed space returns to disk while the server runs, and `t3 doctor` applies the same cleanup.
- Settings → Maintenance & about → Storage & cleanup shows how much each machine's database grew or shrank a day over the past week.

## 2026-11-25 — Codex turns stop at the prepaid credit cap

- A turn running on a Codex account's prepaid credits kept going after the count reached the cap you set, or after the plan ran out for work the credits were not allowed for. It now stops as soon as a reading shows that, with the same explanation a refused turn gives, and so do turns running on credits when you clear the cap or narrow it to other threads.
- Before a turn starts on a Codex account with prepaid credits, T3.CodeShip reads the account's usage again when its last reading is more than two minutes old, so a stale reading can no longer let a turn spend credits you did not allow.

## 2026-11-25 — A worktree's base commit is looked for on every remote, and Git errors quote no names

- A new worktree from a commit its checkout lacks now asks the project's remotes in turn, the primary first, and passes over one that cannot be reached. A server that refuses to send a commit by its SHA is asked through the branches and tags it advertises, and a named branch is looked up on a lone remote that is not called `origin`. Before, the first remote that failed ended the search, a server that refused SHA fetches made the commit look missing, and a lone remote under another name was never asked.
- A launch refused for its base commit now says which lookup failed and names the remotes that answered without it, so you know where to push it. Before, every refusal said that fetching did not bring the commit in. Fetching a base commit no longer rewrites `FETCH_HEAD`, and a launch that fetched one shows its fetch stage as done instead of skipped.
- `delegate_task` with worktree isolation to a linked machine now refuses only when your checkout has no Git remote. The linked machine checks its own remotes for your commit, and the task fails with its refusal. Before, your machine refused a commit none of its fetched branches held, even one the linked machine could fetch.
- When Git fails, times out or cannot start while CodeShip reads which repository a folder holds, delegation, project reads, scheduled tasks and the pull request list now fail with that reason, a thread's pull request is looked for again, and the next read asks Git again. Before, the folder was taken for one with no repository and kept as such for a while, so a worktree helper could start from the default branch, a scheduled task could miss its project, a project left the pull request list unseen and a thread's pull request was not looked for again.
- Git's error text in failures, logs and clone errors now shows only messages CodeShip knows, with each URL, host, path, ref, name and e-mail in them replaced by `…`; any other line reads "(message withheld)". Before, Git's last lines were quoted as printed with only a URL's credentials removed, so a failure could show your e-mail or a folder path. A project's first commit that fails for an empty Git user name now says to set `user.name` and `user.email`, instead of repeating Git's line with your e-mail in it.

## 2026-11-25 — Stopped threads continue on the prepaid credits you allowed them

- A thread allowed to spend a Codex account's prepaid credits that the plan's usage limit stopped waited for the plan to reset. It now continues on the credits, or moves to another account it may spend them on, as soon as the sweep sees it, when stopped threads resume or switch accounts for you.
- **Settings → Providers & models** shows what is left of each Codex account's prepaid-credit cap under it, and the mobile app's provider settings show it with the threads the allowance covers.

## 2026-11-25 — Choose how much of a Codex account's prepaid credits work may spend

- A Codex account whose plan usage is used up starts no turn on its prepaid credits until you set a cap under **Spend prepaid credits** for it in **Settings → Providers & models**. It is off by default and applies on that machine only. New work still prefers accounts whose plan has room, and once the account's balance has fallen by the cap, no new turn starts on it. The count survives restarts and starts again from zero when you clear the cap.
- An allowance can be limited to chosen threads and the delegates they start; every other thread, scheduled task included, is refused when its turn would spend the credits.
- **Try again** on a usage-limited account, on web, desktop and mobile, now says whether new work can start on it, and if not, until when and why, instead of reporting a release that the next launch would refuse. An agent that releases an account gets the same answer, and the account list agents read shows each Codex account's prepaid-credit state, cap, what is left of it, and the threads it covers.

## 2026-11-25 — `t3` follows a background service that updated itself

- A background service that installed an update itself left the `t3` command on the release it replaced, so commands such as `t3 thread release-worktree` were missing and the old release stayed on disk. Once the service runs the new release, it moves each `t3` launcher of that install to it. A `t3` already on a newer release is left alone. The old release is then removed on the same start. `t3 update` and `t3 uninstall` also recognize a `t3` linked to the install through another path to its folder.

## 2026-11-25 — Linked-machine task result test coverage

- Remote delegation tests now check that a failed task's reply which starts with a blank line is still its result, not the reply before it.

## 2026-11-25 — A failed task on a linked machine keeps its last real reply

- A delegated task on a linked machine whose run failed without an error, and whose last reply was only blank lines in a long thread, reported that it ended without a reply. Its result is now the run's last reply with text, as for a task on this machine.

## 2026-11-25 — Empty leftovers no longer hold a worktree or blank a task's result

- Storage cleanup kept a finished worktree with "Worktree has private reflogs" once Git had deleted a worktree-only ref and left its reflog's empty folders. Those worktrees are released; a reflog that still holds history keeps its worktree.
- A delegated task on a linked machine whose last reply or plan was blank gave the chat that started it a blank result. Its result is now its last reply with text, as for a task on this machine.

## 2026-11-24 — Daily wake usage report

- Run `node scripts/wake-usage.mjs <statev2.sqlite> <YYYY-MM-DD>` to compare confirmed repeat wakes across all chats and the five with the most recorded tokens for a UTC day. The read-only report shows where missing observations affect the result.

## 2026-11-24 — Fixed-time retries and recreated tasks

- A delayed task keeps its occurrence when a local slot falls at or before retry eligibility. Replaying that occurrence sends one prompt, and a successful retry records its chat in run history. Editing its schedule starts a new occurrence, and recreating the task can send a fresh prompt even in the same clock tick.

## 2026-11-24 — Fixed-time task usage accounting

- A local task delayed by an account usage limit keeps its original scheduled occurrence across retries, restarts, and time-zone changes. Older retries with insufficient timing information count as unknown.

## 2026-11-24 — Mute, follow, and color-code threads

- Open a thread’s menu to mute its notifications, follow it for completion and Needs you alerts, or give it a color marker. Follow overrides per-event alert preferences. Mobile push still requires device and connection notification permissions. Both choices sync across devices. You can also change them from the command palette on web and desktop or from the mobile thread header.
- Each completion, failure and request for approval or input alerts once on iOS and Android. Renaming a thread or a repeated update no longer alerts again, and Android now shows one notification per thread instead of combining events that arrive together.

## 2026-11-24 — Usage figures follow every usage setting

- Changing any setting the Usage page reads starts a new scan. The figures and scan errors from before the change are no longer shown while it runs, on web and mobile. This covers prices, model aliases, the model filter, Cursor Keychain access, and turning a provider on or off. It also covers a provider's home folder or environment variables.
- Usage figures that include a transcript the scan could not read are labelled as possibly incomplete instead of "Ready" or "Usage up to date".
- When a refresh times out, the page keeps the last figures it had for the same window and settings and marks them as possibly incomplete, instead of failing.

## 2026-11-24 — Shipping a branch with release checks pending

- Shipping chats wait for requested checks on installed releases. If a release is delayed, the chat arranges a retry and keeps the checkout needed for verification.

## 2026-11-24 — Codex metadata instructions

- CodeShip’s metadata runtime uses fewer input tokens for titles and other generated text by skipping personal Codex instructions. It retains repository guidance and the selected account.
- The npm launcher verifies the cached CLI before each launch and can restore the requested version offline after an interrupted update. WSL defers runtime replacement while a mounted backend is using its Codex helpers.

## 2026-11-24 — Requests stop waiting when a linked machine goes quiet

- When a linked machine stops answering, CodeShip detects it sooner so delegated work can retry without waiting for the connection to give up.
- Asking which providers a machine can run, or delegating to one there that was last seen unusable, now answers within a minute even when checking that provider takes longer, and even when a role's provider and its fallback, or several new chats' providers, all need a check. Asking again while a provider's check runs waits for that check instead of starting another. The slow check finishes in the background, and the answer says it is still running, so a slow check on a linked machine no longer looks like the machine stopped answering.

## 2026-11-24 — A task delegated to a machine that was away finishes sooner

- When a linked machine running a delegated task stops answering (asleep, shut down, or restarting for an update), CodeShip now waits at most 30 seconds after a failed try before trying again, instead of backing off to 5 minutes. A machine that comes back hands over the task's result that much sooner. Moving the finished task's chat there off that machine's active list is retried for up to 20 minutes after the result arrives.
- A task that could not start on a linked machine now says why it could not start, also when recording that fails at first. Before, it then said only that its chat there was not found.
- Delegating a task to a linked machine whose answer is lost on the way, as on a dropped connection, now returns the task, and CodeShip sends the start again until that machine answers, without starting it twice. Before, the call failed and the task was stopped there although it had started. A task stopped or cancelled before its start reaches that machine now has its chat there stopped once the start arrives, instead of left running.
- Cancelling a delegated task again with the same request, or a cancel whose answer was lost on the way, no longer stops new work started in its chat on the other machine since the first cancel.
- A delegated task whose start lost its answer keeps being sent while the linked machine cannot be reached for a while, instead of being stopped there although it may have started. A task delegated to a machine none of whose addresses answers fails at once with `unreachable`, as nothing reached it, and an error page from a gateway on the way counts as a lost answer, since the machine may have acted on it.

## 2026-11-24 — A landing's checks read only the commit it lands

- The landing turn runs its checks in a private checkout of the commit it pushes, so an edit to the lander's worktree while they run can no longer slip past them.

## 2026-11-24 — Finished worktrees are released again

- Storage cleanup kept every finished worktree whose Git metadata had a `refs` folder, which Git 2.56 creates for each worktree, with "Worktree metadata requires its owner". Those worktrees are released again unless they hold refs of their own, and the reason now names the metadata it found.

## 2026-11-24 — A delegated task in plan mode returns its plan

- A delegated task that ran in plan mode and ended with a proposed plan reported "Child task completed without an assistant result" to the chat that started it. Its result is now the proposed plan, also when the task runs on a linked machine.

## 2026-11-24 — Usage stays visible while it updates

- Usage keeps the last complete totals while a new period or filter loads. Background refreshes leave current figures at full opacity.
- Usage periods advance automatically. Limit countdowns and pace marks update on the Usage screen and sidebar, and account bars keep their order across resets.
- When an environment's scan fails, Usage keeps the figures every selected environment last shared and names their exact time range, on web and mobile. An environment that loses access never brings its old figures back, and a failed scan's notice names the period it was for.
- A Mac with a saved Cursor login but no Cursor app no longer counts as reading the Cursor account, so other machines keep their **Enable Cursor usage** prompt. On mobile, an account's details count a reset credit's expiry down each minute.

## 2026-11-24 — Commands wait for a saturated CPU

- `t3_command_run` now also holds a new command while the machine's CPUs are saturated (busy at or over 0.95 per core), as it already does when memory is short. Before, 18 commands, mostly test suites and pushes, could start together on a 12-core machine, run many times slower and fail their guarded timeouts. A held command waits in the same queue, `task_status` says it is waiting for CPU, its time limit counts from when it starts, and it is never refused. When none of this server's commands is running, the first queued command starts whatever the reading, so a machine loaded by other programs still runs commands.

## 2026-11-24 — Shell tests run the Mac's real bash in check:changed

- On macOS, `vp run check:changed` now runs the setup-script and desktop-release signing tests outside Vite+'s file tracker, which swaps every `bash` and `sh` for its bundled Oils shell. They no longer fail with `osh usage error: got invalid flag '--noprofile'`, and a new test that starts bash with bash's own flags must be listed the same way. No change to the app.

## 2026-11-24 — Release a finished worktree

- `t3 thread release-worktree` now accepts the documented command with `--save-ignored` omitted. Ignored files keep the checkout in place by default.

## 2026-11-24 — Auto reviews on one provider when the other cannot run

- Auto mode asks for an independent review from the other provider only while one of its accounts can run that provider's Auto model. When none can (out of usage, signed out or turned off), or that reviewer fails to start, the independent review runs on the coordinator's own provider's Auto model in a fresh chat instead of being reported as incomplete. When no account can run a reviewer at all, the coordinator's own review is the only one, and its report says so.
- A delegated task whose target names an account, provider, model or options now runs exactly as named. Before, a child of an Auto chat could be moved to another account or to Auto's other provider, with Auto's saved options in place of the named ones, so a reviewer named on Claude while Codex was out of usage went to Codex and failed. A child that names nothing still follows its Auto parent, and `delegate_task` takes `auto: true` to start a child on Auto mode's pick; Final review asks for a reviewer set to Auto that way while Auto mode can run. Options a child inherits, also from a model saved by an alias, and Auto mode's saved options drop values the model no longer offers.
- A delegated task whose role model in Settings is set to Auto starts where Auto mode starts a new chat, and on its saved model while Auto mode cannot run. Before, it started on the saved account, or on the parent's model when that account was signed out.
- A delegated task in another project's worktree uses that project's accounts and Auto settings, so an account turned off there no longer takes it.
- A task an Auto chat hands to a linked machine without naming a model stays Auto there, on that machine's Auto settings, and runs on the chat's model while Auto mode is off there. A request for Auto mode while it is off is now refused with the code `auto_mode_unavailable`.
- A review target uses the model id the account lists and keeps only the saved options that model still offers, so a stale effort level or a primary saved by its display name no longer stops the reviewer from starting. A primary the catalog now marks legacy still counts as a reviewer.

## 2026-11-24 — check:changed leaves a split index intact

- With `core.splitIndex` on, the copy of git's index that `vp run check:changed` hashes the working tree through could write a new shared index into the repository and remove the one the repository's own index still used, leaving that index unreadable. The copy no longer writes or removes shared indexes. No change to the app.

## 2026-11-24 — A landing waits through a Mac's sleep

- A landing waiting in main's landing queue ends its wait when origin stays unreachable for 10 minutes, and a landing giving its turn back tries for as long. On macOS that limit counted the time the Mac slept, so a landing left on a closed laptop gave up during a brief wake without a network, or left main's turn held until its lease expired. It now counts only the time the machine is awake. No change to the app.

## 2026-11-24 — Library upgrade instructions corrected

- The weekly library upgrade's instructions now say that its landing step takes only a full commit id. No change to the app.

## 2026-11-24 — Restart tests of delegated runs no longer hang

- Maintainers: the restart tests of delegated runs drive the server until the delegated run ends, so they pass whichever restarted run starts first instead of hanging about one run in five.

## 2026-11-24 — New projects keep the default model they are given

- A project created with a default model, by an agent's `t3_project_create` or through the server's project API, now starts with that model instead of with none.
- `t3_project_create` with only a title, which makes a new repository, now takes a default model too.

## 2026-11-24 — Chats queued during a sleep start after the computer wakes

- A queued chat that fails to start in the first two minutes after the computer wakes, while the network and sign-ins come back, now starts again on its own, as it does after a network error (**Retry threads after network errors**, on by default), instead of failing with "The provider could not start this turn". The same applies when the computer sleeps or the server stalls while a provider starts the turn, when that start loses its connection, and when Claude's MCP tools do not finish registering right after a wake. This covers every provider while its session opens; once the message is on its way, only a start that CodeShip knows failed before the message was sent starts again, because otherwise it cannot tell whether the message arrived and will not risk sending it twice. Failures the provider explains, such as a needed sign-in, an account the provider turns away, a usage limit or a setup error, still stop the chat, even right after a wake.
- Several Claude chats on one account that start together after a wake no longer race to renew an expired MCP sign-in, which could sign that MCP server out. Each waits for the renewal in progress, and a start that outlasts the wait starts again on its own. A renewal that fails is tried again before the chat starts, up to three times a minute apart; after that the chat starts anyway, so an MCP server that stays down does not hold every chat.
- A start failure whose message is generic keeps the types of its underlying errors with the run, without their text, so it can be diagnosed after the logs rotate. The server log records the redacted cause of every start failure.
- A chat whose provider turn fails as soon as it starts, or that is stopped before its provider turn starts, including while CodeShip prepares context from other chats, no longer leaves its browser tab marked as in use by the agent, or keeps collecting that provider session's events, until the server restarts.

## 2026-11-24 — Name the files that changed during check:changed

- When files change while `vp run check:changed` runs, its failure now lists the changed paths, up to 20, so the writer can be found without another full run.
- Tests that build fake binaries or a throwaway Knip project now do it in gitignored folders, where check:changed does not count them as changed files, and the `t3code/no-checkout-temp-dir-in-tests` lint rule stops tests from making temp folders elsewhere in the checkout.

## 2026-11-24 — Weekly library upgrades are ready

- A weekly task is ready to move every library, Node, pnpm, Electron, the Rust crates' dependencies and the GitHub Actions to their newest stable releases, the day after the sync from T3 Code. It takes only releases at least 3 days old (a younger one only when it fixes a known vulnerability), reads every changed install script before it runs, ports local patches, and lands only after the full checks and two reviewers pass. The mobile app's native packages keep following T3 Code, and a version it cannot take yet is recorded as a hold and retried every week. No change to the app.
- Like the sync from T3 Code, the library upgrade lands the exact commit its checks and reviewers passed, so a commit made in its folder while it waits for its turn can no longer land unchecked.

## 2026-11-24 — Export a thread as Markdown

- Choose **Export as Markdown** in a thread's menu or the command palette to save it as a `.md` file; on mobile, the same action on a thread row shares the file. Each message renders in the file as it does in the chat, formulas and chat-only formatting included: it is kept as written where it reads the same there, rewritten where it would not, and shown as a Markdown code block in the rare case neither works. References and footnotes stay within their message, and raw HTML shows as text, an HTML block as a code block. Failed commands and tools are marked, the window stays responsive while a long thread exports, and on mobile a new export cancels the one in progress.

## 2026-11-24 — Require Git 2.47 on development machines

- `machine-config.json` now requires Git 2.47.0 or later. `node ~/.agents/tools/machine-config.mjs check <checkout>` reports an older Git, which takes minutes on the UTF-16 rows of the Git driver tests. No change to the app.

## 2026-11-24 — Compact density and an accent colour

- Settings → Appearance has a **Compact spacing** option that tightens thread lists, chat message gaps and settings rows on web and desktop, and the home thread list on mobile.
- Pick an accent colour from eight hues, or keep your theme's own. It applies over any theme and meets contrast requirements in light and dark.

## 2026-11-24 — Open a thread beside the one you are reading

- Right-click a thread and choose **Open in side panel**, or Alt-click (Option-click on Mac) to open it beside your current thread.
- In the command palette, highlight a thread and press **Alt+Enter** (**Option+Enter** on Mac). Use **Open in main view** to move the thread into the main view.
- Opening a file, browser tab, pull request or side chat from a thread in the side panel moves that thread to the main view with it open.

## 2026-11-24 — Scheduler test coverage

- Scheduler changes run the notebook cleanup test and skip 29 unrelated attachment cases. Changes to attachment handling or document extraction still run all 30.

## 2026-11-24 — Changed-file checks resume completed test work

- Maintainers: `vp run check:changed` saves passed test groups when the test step ends and its inputs still match, so a retry after a timeout, in any worktree or chat with its own install, reuses them at the same commit with the same file modes, matching inputs, tracked environment, user, umask, host capabilities, Git version, system Git configuration, and Git ignore and attributes files under `~/.config/git`. Its tests run without your global Git configuration, as on CI, so a setting there such as a hooks path or commit signing no longer changes them.
- Maintainers: `check:changed` and the weekly upstream sync read Git's file lists as Git wrote them, so a file whose name has a quote, backslash, non-ASCII character or leading space is no longer misread. `check:changed` and `test:cached` stop with the name of a file whose name is not UTF-8 instead of leaving it out, and the upstream sync stops at a conflicted file whose name is not UTF-8. A rebase, merge or upstream sync that merges the release notes keeps a byte in them that is not UTF-8 as it is. `test:cached` stops when `--uncached` names a file the checkout does not hold, instead of running that file cached. `check:changed` skips a test the working tree deleted and no longer fails when a file replaces a tracked directory. `check:changed` takes its files, and the tests beside them, from the tree it records for the push gate, so it checks what a commit of the checkout would hold under Git's own ignore and case settings: an ignored test beside a changed file no longer runs, and a changed file that tree names in a case the disk does not hold stops the run. It finds the tests beside a changed file, and the tests that import it, where Git, the disk and an import spell a name or folder in different cases or Unicode forms. It runs them through the same exact-file runner as `test:cached`, under the test script of the nearest enclosing package that has one, and a test that package's config leaves out passes, as `vp test run --passWithNoTests` would. It refuses a package test script that adds anything but `--passWithNoTests`, `--config`, `--dir` and `--project` with literal values, since a filter such as a file name or `-t` would pass a test it never ran, and `|| true` would hide a failure; a change that adds such a script fails its own check instead of a later one. A change under the vendored `.repos/` references, in any case Git spells the folder, no longer runs their tests, and they no longer count toward a run that selects every test. Both stop at a test Git lists whose path holds a backslash, which Vitest cannot run, instead of passing without running it.
- Maintainers: the tree `check:changed` records for the push gate now holds a same-size edit made in the second Git last wrote the index, so such an edit no longer fails the run with "files changed while the checks ran" or lets the gate accept a pass for the older tree. It also reads that tree in a checkout or temporary folder whose path holds `:` (`;` on Windows), which Git used to split into two paths.

## 2026-11-24 — Maintainer scripts share one limit for Git output

- Maintainers: the PR size label no longer fails on a pull request that changes thousands of files, such as a sync of the vendored references. It, the release-notes driver, the evals, `test-cached`, the background-live verifier and the mobile showcase read Git output up to the shared 256 MiB limit, instead of Node's 1 MiB default or their own 32 MiB and 64 MiB limits.

## 2026-11-24 — A landing takes over a turn its lander left on the same machine

- Maintainers: a lander records the landing lease it takes in its clone's Git folder, and on Linux a lander waiting in another worktree of that clone takes the turn over once that lander has exited in the same kernel boot and PID namespace with no push to main in flight, instead of waiting up to three hours for its lease to expire. `node .github/scripts/landing-turn.cjs holder` prints the current lease and, when a worktree of this clone took it, the checkout and process that hold it.

## 2026-11-24 — The upstream sync lands the commit it verified

- Maintainers: `node scripts/upstream-sync.ts check` records the commit its pass covered, and `land` pushes only that commit and reports it. Both refuse a checkout with uncommitted or untracked files, and `check` one that does not hold the upstream merge, such as one reset to main or a commit with the merge's files on main's commit.
- When the checkout is not on the checked commit, `land` reports `unchecked` with both commits instead of pushing, and a push whose reply was lost counts as landed only when main holds the checked commit. When main moved, `land` merges it into the checked commit without moving any branch or the checkout, and returns the merge for the sync to fast-forward to and check again. The release notes merge by date with the repository's merge driver, the sync's entries above main's of the same date, and a merge that leaves Git anything else to decide, such as a directory rename split, holds instead.
- Maintainers: the upstream sync, landings, the `check:changed` receipt and the release-notes check no longer stop with `ENOBUFS` when Git prints over 1 MiB, such as a merge of main with thousands of conflicts, or release notes past 1 MiB, which they would have reached within weeks.

## 2026-11-24 — A landing checks before it waits and gives the turn back reliably

- Maintainers: `node .github/scripts/landing-turn.cjs land` rebases a branch that is behind main and runs `check:changed` before it waits for the landing turn, so a conflict or a failing check stops it at once and holds no turn. It first lists, once, the other local worktrees with unmerged work on the same files, so a conflict comes with the work to reconcile it with. When main stays still during the wait, the turn lasts for the push alone; when main moved, the lander rebases and checks again under the turn. A landing whose checkout moved to another commit while it ran stops instead of landing a commit its checks did not cover, and a fetch or push of main that stops answering ends the landing after ten minutes instead of holding the turn until it expires.
- A branch that was behind main starts the landing again from the rebased tree, so the wait and the turn run the rebased copy of the landing script, with main's changes to it, instead of the copy the branch started from. It continues through a command of its own, so a copy that cannot continue such a landing refuses it instead of starting another.
- A landing tries again when a passing network failure stops it from giving the turn back, instead of leaving the turn held for up to three hours.
- The pre-push hook lets a push that only gives the landing turn back through without loading the checkout's scripts, so a checkout whose landing script does not load can no longer leave the turn held. It also reads each pushed ref from the right, so a push to main whose source is a revision with a space in it, such as `HEAD^{/fix it}`, no longer skips the landing turn and the `check:changed` pass.
- The landing turn's timeout test holds its stalled push until it releases it and gives the git reads around that push ten seconds instead of two. The testing guide says how to test a timeout that way.

## 2026-11-24 — Faster replay fixture cleanup checks

- Replay fixture cleanup tests now load only the configuration they exercise, shortening local test runs.

## 2026-11-24 — Agent launches and model changes refuse options the model does not offer

- `t3_thread_launch` now checks the options of a given model as `delegate_task` and `create_threads` do, and refuses one the model or account does not offer, naming it, instead of starting a thread that silently runs without it (such as `serviceTier` on a managed Codex account).
- A task delegated to a linked machine is refused an option named for it that the model there does not offer. Options it inherits from your chat that the model there does not offer, or that your chat repeats, are dropped, as for a task on this machine. A linked machine on an older version still takes the task with every option, as before, and a task from an older machine has the options its model does not offer dropped rather than refused.
- A retried launch keeps the model and options it was accepted with.
- `t3_thread_configure`, a project's default model set with `t3_project_create` or `t3_project_update`, and a scheduled task's fallback models refuse a model or option the provider does not offer, naming it, instead of saving a selection a later turn cannot run. A fallback on an account this machine does not have, or has not installed, is left for the machine that has it.

## 2026-11-24 — See what needs you from a new thread, and submenus that stay on screen

- On web and desktop, a new thread's empty composer lists the threads that need you, as the sidebar's Needs you does, before your recent threads. Recent threads list running threads first, latest started first, then the threads you last sent to, and follow the sidebar's project and machine scope and its scheduled-task placement.
- On web, a context submenu with no room on the right opens to the left of its item and stays there, and deeper submenus keep going the same way instead of covering the menus they came from. In a right-to-left layout, submenus open to the left and the Left arrow opens them.

## 2026-11-24 — Claude starts with Ultracode exactly as the chat sets it

- A Claude chat or delegated task with Ultracode off could still start with it on when the Claude launch arguments turned it on, with `ultracode` in `--settings` or with `--effort ultracode`. Starting a chat now follows the model's Ultracode toggle and effort, the same as switching models mid-chat, so Ultracode stays off unless you turn it on. Generated titles, commit messages and pull request text follow the model's Ultracode and Fast mode toggles over the launch arguments too. When your organization's managed Claude settings set `ultracode` to the other value, Claude Code would ignore the toggle, so the message is refused with the reason instead, and the chat stays as it was.

## 2026-11-24 — Resume chats promptly after a restart

- A chat ready to resume while the server checks its memory queue now starts as soon as memory permits, including during startup.

## 2026-11-24 — Keep schedule edits made during a missed run

- Editing a task while the scheduler skips a missed run now preserves the new schedule. Run history records the skip only when the scheduler advances that occurrence.

## 2026-11-24 — Preserve ignored symlinks during worktree release

- On macOS, worktree owners can save ignored dependency trees containing relative or dangling symlinks. When a release request fails before publication, CodeShip removes redundant backup links where the checkout still has the original files.

## 2026-11-24 — Release a delivered task’s worktree

- Checkout owners can queue a release for one completed run, save its ignored files, and name the refs that preserve its history. The server waits for delivery and teardown, then releases the checkout. A follow-up opens a fresh checkout.
- Worktree cleanup can finish a progressing inspection that takes longer than thirty seconds. A stalled or incomplete inspection keeps the checkout.
- Commands, terminals and providers can start in other checkouts throughout a release. A damaged release request keeps its checkout and allows other releases to finish.

## 2026-11-23 — Cached test results

- The cached test runner applies the package’s Vitest configuration and checks that every selected file produced a result in each scheduled project before caching success.
- Package filters and runtime settings follow `vp test run`. If overlapping projects produce results that Vitest cannot attribute to a single project, the runner reports an incomplete group and leaves it uncached.
- A stale Git entry beneath a directory replaced by a file no longer interrupts selection of other tests.

## 2026-11-23 — Relay executable validation

- CodeShip requires the relay’s version command to exit successfully before selecting an executable or activating a download. It retries a failed version check the next time it looks for the relay.

## 2026-11-23 — Windows landing checks

- The landing tests exercise lost Git push replies, expired leases, and large lists of changed files on Windows using temporary repositories.

## 2026-11-23 — OpenCode questions and permissions

- On resumed chats, OpenCode routes questions and permission requests to their originating turn when the native session identifies it.

## 2026-11-23 — Replay of accepted sends and delegations

- Retrying a keyed send recovers its original delivery after the run settles or its thread is archived. Repeated delegations resolve to the task and destination first accepted.

## 2026-11-23 — Replay tests release their temporary files

- Provider replay tests remove their temporary directories when they finish, fail, or are interrupted, preventing repeated runs from filling the disk.

## 2026-11-23 — Accounting for provider background work

- Background completions in ACP, Claude, Codex and Muse carry their originating run when it can be identified. Duplicate ACP completion notices are counted once. Retrying a failed wake retains the original task even when a later task reuses its ID. Replacing an ACP runtime or a Muse host clears its pending reports.

## 2026-11-23 — A scheduled chat starts with what its run condition found

- When a task's **Check before running** command finds work, the chat it starts now gets the check's reason, and the `unit` its JSON answer names (a work item, a pull request or a settlement id), at the end of its first message, so the agent starts on that work instead of looking for it again. **Run history** shows the same reason and unit.

## 2026-11-23 — Remote delegation test coverage

- Remote delegation tests now exercise keyed launches with the destination thread’s actual project, modes, and link ownership.

## 2026-11-23 — Access checks for repeated thread launches

- Retrying a keyed MCP thread launch checks the thread's current project, link access, and modes before returning its details.

## 2026-11-23 — Accounting for messages, failover and review

- New owner requests and accepted guest messages receive a demand ID. Steering, failover, and final review retain the original demand. Delegated questions and completions use their recorded sources. On-return compaction shares the demand ID of the following message.

## 2026-11-22 — Stopped usage scans end cleanly and slow compressed transcripts finish

- Stopping a Usage scan while it checks where a transcript left off no longer crashes the server, and a stopped scan does no more reading.
- A compressed (`.jsonl.zst`) transcript that produces no output for a while as it decompresses no longer makes the Usage scan give up as stalled and start again.

## 2026-11-22 — Saved usage works with several T3 processes at once

- Saved transcript usage is now kept as separate snapshot files. Several T3.CodeShip processes on one machine can add to it at the same time without taking a lock, so a Usage scan never waits for another process to finish saving.
- If saved usage is damaged, can't be read, or comes from a newer version, the file is kept and the Usage page marks the figures as partial. They count in full again once the file can be read. The cache from an older version is moved in and merged once, even when several processes start together.
- If saving fails at shutdown, the error log says how many transcript files were left unsaved. Saved rows older than 92 days are removed before every save.

## 2026-11-22 — A Windows command's folder is free as soon as it ends

- On Windows, the hidden wrapper that runs a `t3_command_run` command now works in its own run folder and starts the command in its `cwd`. Before, the wrapper worked in the command's folder and outlived the command for a moment to record how it ended, so an agent that removed that folder, such as a worktree, as soon as the command's end reached it could be refused with "being used by another process".
- Maintainers: a landing that warns about another worktree with unmerged work on the same files now names that worktree's path as the system writes it, as in `C:\Users\…`, where Git for Windows gives `C:/Users/…`.

## 2026-11-22 — Relay client installs keep each other's locks

- CodeShip checks the version that each managed relay binary reports and reuses the exact pin even when an older release folder contains it. New installs use a separate cache tree and hold a SQLite transaction until they finish. The lock survives a host suspend, and the OS releases it if the installer exits.
- Upgrades can reuse the pinned relay from either previous cache layout while offline. Cleanup shares the install lock. A later tunnel registration retries cleanup if the lock is busy, a cache scan fails, or an obsolete executable cannot be removed. It retains a rollback binary and removes only identified older executables for this machine’s platform and architecture from the new cache. Legacy files, staging files and binaries reporting the pin or a newer version are preserved.
- A recent legacy lock gives the older installer time to finish. CodeShip can proceed in its own directory as soon as all identified legacy owners have exited, or after 30 minutes if ownership remains uncertain. It preserves the legacy lock and binary. Relay archive extraction has a two-minute timeout.

## 2026-11-22 — Long keys work for tasks on linked environments

- Starting or cancelling a task on a linked environment no longer fails when the chat's request key is at the 256-character limit.

## 2026-11-22 — Release build tests pass on Windows

- The staged-install tests no longer depend on how the host runs `vp`, and the development launcher's file-permission test is skipped on Windows, which has no POSIX permissions, so the Windows check passes for release build changes.

## 2026-11-22 — Filter, tag, and sort threads

- Filter the thread list by status on web, desktop, and mobile. The list shows when a filter is active and gives you a quick way to clear it.
- Add, remove, and filter by thread tags on web, desktop, and mobile. On web and desktop you can tag several selected threads together.
- Sort threads by last activity, creation, or name on web, desktop, and mobile. Pinned threads keep their manual order, and Settled stays in the order threads settled.
- While a status or tag filter is on, **Show more** in Settled and chat folders reveals loaded matches first. If more are needed, each press loads one page from each available machine at the current cutoff. Changing filters resets folder paging, and **Show less** on web and desktop returns that folder to its preview and releases its pages. A separate retry button handles failed page reads.

## 2026-11-22 — Unclosed display math no longer flattens the lists after it

- A `$$` or `\[` that never closed turned every later list and quote in the message into plain paragraphs, even after a blank line. Display math now ends at a blank line, as in TeX, so an unclosed opener stays text and the lists and quotes after the next blank line keep their structure. Display math that contains a blank line now shows as text.

## 2026-11-22 — Commands wait for memory before they start

- `t3_command_run` now waits until the machine has memory for a command before it starts it, as scheduled runs, delegated tasks, emulators and chats that resume by themselves already do. Before, every command started at once, so when many resumed chats started commands together after a restart, their shell wrappers alone could use up the free memory. A waiting command is never refused: commands start in the order they were asked for, `task_status` reports them as queued with the reason, each time limit counts from when the command starts, and a waiting command keeps its place through a restart. A waiting command whose task is cancelled or whose chat is archived never starts, and its task says why. The **Wait for memory before automated starts** setting in **Settings → Maintenance & about → Background activity** covers them too.
- The update prompts no longer call every open command "running": a queued command carries on through the update just as a running one does.

## 2026-11-22 — Delegated tasks on an Auto model keep the options they are given

- A delegated task, or a thread an agent launches, on its parent's Auto model or on a role or reviewer model set to Auto ran the effort and other options saved for Auto instead of the ones the agent gave. A target that gives options now runs on that model with them, keeping the parent's other options when it is on the parent's account and model, named by slug or alias (on a linked machine by its slug, since an alias there can name another model); one without options still runs as Auto. Options a role or reviewer model rejects now fail the call instead of quietly running the task on the parent's model, and a task on a linked machine that gives one option twice fails instead of keeping one of them.
- A role's model that its account no longer offers now falls back to the parent's model, as a removed account does, instead of starting the task on a model that cannot run, also when the account is rechecked first.
- `create_threads` now reports the account and model its prompt's run starts on, when routing moves it off an account at its usage limit, and a retry of the call reports that run even after the thread has started others.

## 2026-11-22 — Landings take turns in arrival order

- Landings on main now wait in a first-come, first-served queue. A later landing can no longer jump ahead by polling first when the lease is released. If a waiting lander crashes, its entry stops blocking the queue after it goes stale.
- A landing that joins the queue comes after every landing it finds waiting there, even when that landing's machine clock runs ahead; landings that join at the same moment, before either can see the other, go in the order of their machines' clocks. A queue of any length keeps moving, and a waiter reads a bounded part of it per poll. Entries origin will not delete block no one and are reported once: a crashed lander's, or a waiter's own old names, which no longer keep it from a free lease, and the waiter keeps renewing its entry, so it keeps its place. A landing whose entry origin refused joins again behind the landings that came meanwhile. A lander whose take reached origin while its answer was lost keeps the turn instead of waiting behind itself, unless the lease expired before the take was confirmed, and its checks get the time that lease has left.

## 2026-11-22 — A new worktree starts from a pushed commit no fetched branch reaches

- A thread started in a new worktree from a pushed commit that none of the checkout's fetched branches reaches, such as one on a branch a single-branch clone does not fetch, now starts. The launch fetches the commit itself, from the primary remote first and then the project's other remotes. Before, it fetched only the primary remote's branches and refused the commit as missing.
- `delegate_task` to a linked environment now fails with "Unable to read this thread's project." when your thread's project cannot be read, instead of asking for a `target.projectId` it does not need or starting a worktree helper from that project's default branch.

## 2026-11-21 — Commands stay awake on a Mac

- On macOS, a command an agent starts with `t3_command_run` now keeps the Mac from idle-sleeping while it runs, so long test suites, builds and pushes no longer fail when you step away on battery.

## 2026-11-21 — Usage scans share one refresh

- The Usage page shares one transcript scan with its slow-source refresh. If a scan runs past the request deadline, the page can show the figures already collected while the scan continues. New transcripts can take up to five seconds to appear.

## 2026-11-21 — Worktree helpers in another repository on a linked machine start from its default branch

- `delegate_task` with `isolation: "worktree"`, a linked environment, and `target.projectId` naming a project of another repository there now starts the helper in a new worktree of that project from its default branch. Before, it passed your thread's commit, which that repository cannot have, and the launch failed with only "git worktree add failed". A project of your thread's repository still branches from your pushed commit.
- A new worktree from a commit that neither the checkout nor any of its remotes has is now refused before the thread is created, naming the commit, instead of failing later while the worktree is prepared. CodeShip asks each remote for the commit itself, so one pushed on a branch the checkout does not fetch, as in a single-branch clone, is found.
- A worktree helper is no longer started when your thread's project cannot be read: the call fails with "Unable to read this thread's project." Before, the helper was taken for one of no repository and started from the default branch, or asked for a target it did not need.
- A worktree from a missing commit now reports it as a missing ref (`ref_not_found`).

## 2026-11-21 — The ACP terminal kill test expects SIGTERM on Windows too

- Maintainers: Effect's kill now ends a Windows process through Node's own handle, which reports the signal, so a killed ACP terminal command reports `SIGTERM` on Windows as it does elsewhere. The terminal kill test still expected no signal there and failed on every Windows run; it now expects `SIGTERM` on every platform. No change to the app.

## 2026-11-21 — `check:changed` keeps its pace on a busy Windows machine

- Maintainers: on Windows, `check:changed` no longer starts PowerShell after each git call to end what git started once git has exited. It still ends the process tree of every check step, and of a git call that is killed or that leaves a process holding its output. Each walk took about 1.7 s on a machine at full CPU load, and a run makes 18 git calls one after another, so each `check-changed.test.ts` launcher test took 48 to 58 s there, close to the 60 s test limit, which a landing could then fail on load alone. They now take 16 to 24 s.

## 2026-11-21 — Lint catches a test timeout passed through a const

- The `t3code/no-test-timeout-or-unreasoned-skip` lint rule now reads a test's options the way a test run does. It follows `const` names, object spreads, `satisfies`, `as` and keys held in a constant or a template literal, so `const options = { timeout: 180_000 }` passed to a test, a hook's time limit held in a constant, `{ [key]: 1_000 }`, `{ skip: SKIP }` or `vi[name]({ testTimeout: 120_000 })` is reported like the literal. So is a time limit worked out from numbers, as in `2 * MINUTE` or `slow ? 60_000 : undefined`, a timeout set on some runs only, as in `...(slow ? { timeout: 5_000 } : {})`, one set through another `const` name for the same object, and one the file keeps while it changes or deletes another option, as in `options.concurrent = true`. Before, putting the override in a constant or behind a condition hid it from the rule. A skip is reported only when every run keeps it, so one a later option turns off, as in `{ ...defaults, skip: false }`, one the test file turns off or deletes before the test runs, as in `(options as Options).skip = false` or `delete options.skip`, and one set on some runs only, like a `skipIf`, are not. A branch no run takes, as in `defaults || { timeout: 90_000 }` with `defaults` an object or `if (slow) options.timeout = 90_000` with `const slow = false`, counts for nothing, and the other arm of one every run takes counts for nothing either. The rule applies the changes made before the test registers in the order they run, those in the statement that registers it included, as in `options.timeout = 5_000, it("slow", options, test)`, counts one a loop repeats and ignores one made after it. A change nested in an earlier statement, as in `if (ci) options.skip = false`, may or may not run, and one in a callback, a class field or a function declaration may run at any time, so it may be the last. `const copy = Object.assign(options, {})` is read as another name for `options`, and only the global `Object` counts, not one the file declares. A file of many `Object.assign(options, options)` lines no longer stalls the linter. It also reports options copied with `Object.assign`, a skip every run keeps truthy, as in `ci || true`, a time limit a call works out, as in `Number("90000")`, `parseInt(limit)` or `Math.max(5_000, 90_000)`, and a property test's time limit or options in its fourth argument, as in `it.prop(name, arbitraries, test, 90_000)`. An object spread into the options, or copied into them with `Object.assign`, gives them what it holds after its own changes, which change no other object, so `delete overrides.timeout` leaves `{ timeout: 5_000, ...overrides }` its timeout. A logical assignment sets an option only on a run whose old value calls for it: `options.skip ??= true` on options without a skip turns it on, `options.skip ||= false` leaves a skip that was on, and `options.timeout &&= 5_000` on options without a timeout sets none; `??=` writes over a `null` or `undefined` skip and `||=` over any falsy one, so a skip of `ci ? true : null` is on for every run once `??=` sets it, and a local variable named `undefined` is not taken for `undefined`. A skip a getter returns is not taken for one every run keeps, even once a setter is given `true` through the options' name or `Object.assign`. Options copied with a spread or `Object.assign` from a function that holds them, as in `{ ...extra }` after `extra.timeout = 5_000`, are reported, a declared `function extra() {}` included, and a function passed as a test's body is never read as its options, nor is one a condition picks or `Object.assign` returns, onto a body a condition picks included. `vi.setConfig` reads the options a function holds, as Vitest does, so `vi.setConfig(configured)` after `configured.testTimeout = 5_000` is reported.
- Every `t3code` lint rule now reads `a[b]` and `{ [b]: value }` as the variable `b`, not as a property named `b`, and a rule that checks a method or key reads it through the constant `b` holds, so `t3code/no-frame-waits-in-browser-tests` reports `el[addEventListener]("transitionend", done)` after `const addEventListener = "addEventListener"`. A file with thousands of changes to one options object no longer makes the rules read each change again for every test. `t3code/no-wildcard-listen-in-tests` reads such a key through the constant it holds, so `listen({ [portKey]: 0 })` with no host is reported and `listen({ port: 0, [hostKey]: "127.0.0.1" })` is not. It also reads the changes a test makes to the options through their name, in the order a run makes them: options given a port, or stripped of their host, as in `delete options.host`, with no other host are reported, and so are options whose host only some runs or a callback add, as in `if (ci) options.host = "127.0.0.1"`, or only a branch no run takes adds, even when `Object.assign` copies it in. A change in the statement that listens counts, as in `delete options.host, server.listen(options)`. A change every run makes that adds a host, such as `options.host = "127.0.0.1"` or `Object.assign(options, { host })`, is not, nor is one whose key the rule cannot read. A socket path is no host: Node listens on the port when the options give one, so `listen({ port: 0, path })` is reported. Neither is a host Node takes as none, such as `undefined`, `null` or `""`, nor a second argument that is not a string, as in `listen(0, undefined)`, the backlog of `listen(0, 511, ready)` or one a condition picks from numbers, as in `listen(0, ci ? 128 : 511)`. Options that give Node a handle or a descriptor, as in `listen({ fd: 3, port: 0 })`, are not reported, since Node listens on it ahead of the port, while an fd below 0, such as `fd: -1`, which Node does not use, is no descriptor. `new WebSocketServer({ port: 0, fd: 3 })` is reported, as `ws` passes Node only the port and host. The rule follows each combination of port and host a run may reach, and takes the changes in one arm of an `if` or `a ? b : c` together, in order, after those its test makes, and a change on the left of `&&` or `||` as made, as in `if ((options.host = "127.0.0.1") && ci)`, so options that every arm setting a port gives a host, as in `if (ci) { options.port = 0; options.host = "127.0.0.1"; } else options.path = socket;`, are not reported, and a host a logical assignment writes counts only where it writes over the host the options hold: `&&=` only over a truthy one, and `??=` only over `null` or `undefined`, so `{ port: 0, host: "" }` stays without a host after `host ??= "127.0.0.1"`. `Object.assign(options, { backlog: 511 })` adds no host, and a change made after the server listens does not count. `t3code/no-ambiguous-detail-navigation`, `t3code/prefer-effect-fn` and `t3code/no-mobile-pull-request-glyph-literals` read a bracketed method or key the same way, so `navigation[method]("Thread")` with `const method = "navigate"`, `Effect[key](function* () {})` with `const key = "gen"` and `{ ios, [androidKey]: "merge" }` are reported, and `handlers[match]({ run: () => Effect.gen(...) })` is no longer taken for `Option.match`. So do the rules that check a React hook, an Effect method, a text call or key, or a temp folder's path, as in `React[hook](() => total, [items])` with `const hook = "useMemo"`, `Effect["catchTag"]("A", handle)`, `window[method]("Discard changes?")`, `{ [key]: "Try again later" }` or `process[cwd]()`, and a private method such as `this.#beforeEach` is never taken for the hook or method of that name. No change to the app.

## 2026-11-21 — The `check:changed` launcher tests no longer depend on who runs them

- Maintainers: each launcher test starts a real `check:changed` run, which now gets none of the caller's `CHECK_CHANGED_*` or landing-turn settings, whatever case Windows gives their names. Before, the run under test inherited the settings of the run that started the tests, such as a landing's test step limit, so its steps changed with whoever ran it. No change to the app.

## 2026-11-21 — `check:changed` stops a git call that runs away

- **Maintenance:** every git call `vp run check:changed` makes now fails after 5 minutes and its process is killed, so a listing that runs away can no longer hold a core for the rest of the run. Each call normally takes seconds. A git that ignores the stop signal is force-killed 5 seconds later, and a comparison with a remote's `main` that runs out of time fails the run instead of passing for a missing ref. So does a remote's `main` whose commit this clone lacks, with git's message, instead of being skipped: `git fetch` repairs it. A process that git started and that still holds git's output no longer keeps the run from exiting, and neither does any process that code lets run on after it is done with it, while a reader of their output still gets all of it. The pre-push check of a `check:changed` pass and its listing of files marked assume-unchanged or skip-worktree stop at the same limit.

## 2026-11-21 — `check:changed` starts its checks in seconds on Windows

- Maintainers: before its first check, `vp run check:changed` lists the ignored generated sources, declarations and env files its cache depends on. On Windows, Git followed pnpm's `node_modules` links into every package's dependencies, so that listing could take over an hour. It now skips `node_modules`, and a name in another case, such as `NODE_MODULES`, where the file system takes it for the same folder or a lowercase `node_modules` link leads to it, as Node reads dependencies through either, and never follows links, nor reads what Git for Windows lists inside a folder a link leads to, and the run prints how long the listing took. Like git, it stops at a folder that holds another repository, and only there: a `.git` marker file or an empty `.git` folder does not stop it. It matches `.git` in another case, such as `.GIT`, where git does. It tells whether a folder holds a repository as git does: it reads only regular files, so a FIFO there cannot stall it, and takes a `HEAD` that is a link by where it points, which must be under `refs/`, so a repository whose branch has no commit yet stops it. A `.git` link that leads back to itself, which git cannot read either, does not stop it.

## 2026-11-21 — Windows test runs check command environments in PowerShell

- Maintainers: the four tests of what a `t3_command_run` command gets from its agent's shell and the host environment, PATH included, run on Windows again, in PowerShell, instead of skipping there. The ACP terminal test runs its pipe in the host's shell too, cmd.exe on Windows.
- The agent context budget test also checks that macOS offers an agent the same tools as Linux, since the budget keeps no separate value for macOS. The Antigravity attachment test no longer depends on the machine's path separators.

## 2026-11-21 — Monitoring stays visible while it updates

- Monitoring keeps the last overview and chat rows visible while a connection recovers or a period or filter loads, and labels results that are out of date. Refresh spins only when you request it, and a slow environment times out.
- Settled chats update Monitoring in batches. An open chat reads its saved analysis and refreshes when that chat changes. Background analysis uses its own database connections, and failed analyses back off before retrying.

## 2026-11-21 — Monitoring counts every chat in the period

- Monitoring totals, trends and breakdowns now count every analyzed chat that settled in the chosen period, not only the newest 2,000 per environment, and chats still being analyzed are counted separately. Each environment sends compact daily totals instead of every chat, on the days of your device's clock.
- Monitoring says there are no chats only once every environment has answered. Once one has answered or failed, a note names each environment that is still connecting or answering, and each one that is offline or cannot be read, with the reason. Retry reconnects an environment whose connection failed and reloads every page the list needs from one whose answer failed, so one Retry is enough. Refresh and Retry, also in an open chat's analysis, ask again any page or period whose failure was shown before, until it answers, so Show more, or choosing that period again, never brings back an old failure. It shows as busy while the failed answers are asked again, and is not offered when only an update of the environment's server can help. An environment that is only connecting does not keep Refresh busy, and when every environment fails, each one is listed with its error. Before, the sums appeared as soon as one environment answered and left the slower ones out without a word, so 90 days could show less than the 30 days inside it.
- The chat list sorts and filters on each environment and reaches every chat of the period: Show more loads each environment's next page as it is needed, so there is no 500-chat limit and sorting by cost, lifetime or failures finds the top chats of the whole period. A new sort keeps as many rows as were shown, and keeps the old ones on screen, dimmed, until the new order has loaded as many, has loaded all it has, or an environment fails. The list also stays put while a later answer to the same view still loads, so Refresh or a newly settled chat never shows rows mixed from old and new pages, and it changes at once when the period, a filter or the set of environments changes, when an offline environment starts connecting again, or when an environment that was offline or still connecting answers. An environment that is still connecting no longer holds the list or blocks Show more. Each page is sorted on compact keys, so a long period does not load every chat's analysis to show one page. On web and desktop, a new sort that fails keeps the column headers, also while another environment still connects, so you can sort another way again.
- The notes on chats still being analyzed, or that could not be analyzed, count only the chosen project when you narrow by one. A chat renamed or moved to another project after its analysis shows its new name and project at once, in the list and the breakdowns. A project whose chats are all still being analyzed, or could not be analyzed, can be chosen in the project filter too, also on mobile when no chat of the period is analyzed yet. A chat still being analyzed that moves to another project is counted there at once. While a backlog of chats is analyzed, open Monitoring views update after up to 200 chats and when the backlog is done, instead of after every 25.
- An environment whose T3.CodeShip server is older than this version is named in Monitoring with a request to update it, instead of being counted with a cut-off list.
- A stored analysis that cannot be read, or a chat whose stored settle time is damaged, counts as a failed analysis and is analyzed again later, instead of silently dropping out of the sums. Analyses stored by an earlier version that dated a chat differently from its settle time are analyzed again once, right after the update. Every sort of the list and the sums now agree on which analyses are damaged.
- A period starts at the start of its first day in every time zone, also where a daylight saving change skips midnight or the hour before it. Before, such a period could start an hour late or leave out its whole first day. Your device's clock draws the days, and every environment counts each chat on one of them, so the chart never shows a day outside the period, also when a server's time zone data differs from your device's or the browser reports another time zone than the clock.
- A period ends at the end of today, the last day it shows, so every page of the chat list asks about the same chats and the sums match the days on the chart. Every time on the Monitoring screen is on the clock that draws the days and shows its minute, so a chat's settle date in the list is the day it counts on in the chart. On web and desktop those times follow the Timestamp format setting, and a 12-hour setting now holds also in a language whose clock is 24-hour, on the Usage screen too. Refresh moves a period left open past midnight to the new day. On web and desktop, Refresh in an open chat's analysis loads that analysis again. When reloading an open chat's analysis fails, a notice with Retry says the analysis shown may be out of date, instead of leaving the old one on screen without a word.

## 2026-11-21 — Repository commands refuse arguments they do not take

- The landing, upstream sync, CI, release, translation, task cache, relay push and replay recording scripts check their whole command line before they act. Before, most of them ignored an argument they did not read, so `landing-turn.cjs land --quick-precheck` started a real landing and a mistyped `--uninstall` made the task cache installer install. Replay recorders reject invalid selections and blank output paths before starting a provider. The Claude and Codex package commands preserve Bun’s environment-file settings and run the recorder in Node. Use `--dry-run` to see the output path before recording. Mobile behavior checks that each selected case has a compatible device before preparing one. Changing a package command mapping or adding or deleting a repository command selects the argument checks.
- The cached test runner on Windows matches nested package filters, discovered shards and cache exceptions using the same paths as Git. It starts the repository’s Vite+ CLI directly for both the test run and verification of cached results.
- The landing lease test of a push that runs out of time passes on Windows: its unresponsive origin now waits outside the test's folder, which Windows would not delete while a process works in it.
- `vp run --filter @t3tools/mobile generate` starts again. The theme file it loads imported the app's `i18n.tsx`, which Node cannot load, so the generator failed before it wrote anything; a test now runs it the way the package script does and fails when the committed theme files are out of date.
- The Android push watcher no longer loads the relay's whole delivery service, database layer included, to build an alert, so it starts in about half the time.
- The task cache tests pass on Windows. They now point Windows' home folder at the test home as well, and pass the preload to Node as a file URL, the form the installer writes.

## 2026-11-21 — A machine that comes back reconnects without a click

- A linked machine that was away for a while (shut down, asleep, without power, or restarting for an update) could stay **Reconnecting** in the sidebar for up to 5 minutes after it was back, because the wait between tries grew to 5 minutes. While the app is open, it now waits at most 30 seconds after a failed try before trying again, so such a machine reconnects without a click on **Reconnect**.

## 2026-11-21 — A finished subagent no longer opens pull requests from its own worktree

- When a subagent that has its own worktree delivers its result, T3.CodeShip keeps it active while it has unmerged work but no longer looks up or opens a pull request for it. The agent that started the subagent decides how that work lands.

## 2026-11-21 — Recent threads keep their places while chats run

- The recent threads under an empty draft and the thread picker for linking a pull request no longer reorder while chats run. Both now order by when you last sent a message or started the chat, as the sidebar's Working list does, and the draft list shows that time. The draft list also leaves out tasks the sidebar shows under their parent thread, and the web command palette's thread times show when you last sent a message or started the chat.

## 2026-11-21 — Background work on a thread with no run reads the same everywhere

- A thread without a run that still holds background work, such as a finished subagent's, now shows that work in the sidebar the same way auto-settle counts it, so a thread can no longer look idle while settlement treats it as busy.

## 2026-11-21 — A failed worktree launch says why Git refused

- Starting a thread in a new worktree from a commit that exists only on another machine is now refused up front, naming the commit, instead of failing later with only "git worktree add failed". A fetch no longer counts as proof that the remote holds the commit.
- A failed Git command now reports its exit code, and for worktree and branch creation, status and similar commands with fixed arguments, Git's own last lines. The step that creates the branch is no longer reported as "git worktree add failed".

## 2026-11-21 — Claude uses fewer tokens for one-off text generation

- On Claude versions that support safe mode, thread titles, commit messages and other one-off generations skip your personal `CLAUDE.md` and plugins. Account launch settings still apply.

## 2026-11-21 — Claude's held resets say what they clear, or why they cannot

- In `orchestrator_capabilities` with `usage`, every Claude banked reset, usable now or held back, names what it clears in `kind`. When Claude gave only a total because no reset can be used now, the reset has `kind: null` and `kindUnknownReason: "total_only"`.
- When Claude answers that resets wait while the account continues at lower priority, it reads none of them, so `bankedResets` is now `null` with `bankedResetsError: "low_priority"` instead of listing a reset that may not exist.
- Automatic redemption now uses a Claude reset kept for when the account reaches a limit as soon as the account is at a limit that reset clears, even if CodeShip read Claude's resets before that limit was reached. A reset Claude offers now still goes first, and a reset whose kind Claude did not name is never redeemed automatically.

## 2026-11-21 — Chats that resume by themselves wait for memory and start one at a time

- After a restart, every chat it cut resumed at once, which could overload the machine: one had 1.7 GiB free 13 minutes after it started. Chats that continue by themselves after a restart, a network outage or a usage limit now resume one at a time, the chat that stopped first first, each once the one before it has reached its agent, and none starts while memory is short (**Settings → Maintenance & about → Background activity**). A waiting chat says **Waiting for memory** and keeps its place through another restart; a message you send in it starts it at once. Chats you start are never held.

## 2026-11-21 — Landing flags overlapping local work

- Before a landing rebases and checks, it lists other local worktrees whose unmerged branches change the same files, with the branch, worktree path and shared files, so parallel designs get reconciled before they collide.

## 2026-11-21 — Parallel worktree launches on Windows no longer fail on a busy Git config

- On Windows, starting several worktrees in one repository at once could fail with "unknown error occurred while reading the configuration files" when one Git command read `.git/config` while another replaced it. Git now repeats a command that died at that point, since it had not done anything yet.

## 2026-11-21 — check:changed tests changed dependencies

- A changed dependency patch, `patchedDependencies` entry or lockfile version now selects the tests that run that package, so a patch can no longer pass the checks while it breaks a test.

## 2026-11-21 — A closed pull request settles only where the merge rule is on

- Turning on automatic settlement for one project no longer settles threads in a project that has both settlement rules off because their pull request was closed. A closed pull request now follows the project's "settle when merged" rule.

## 2026-11-21 — Thread details show what the agent is doing

- The thread details card now leads with information instead of buttons. A new **Agent status** section shows whether the agent is working, waiting for you (on its own approval or question, or a subagent's approval), waiting on another thread or a background task, queued, stopped, reverted or at a usage limit, for how long, on which model and effort, and the full command or the edit it is running now. Context and usage meters follow it.
- Subagent rows show the model and effort, and what each one is doing while it runs or how it ended.
- A new **Machine load** section shows CPU, memory, swap and disk for the machine the thread runs on, like the Machines page.
- The machine, branch and open-in controls stay folded until you open them, and fold again when you switch threads. **Git actions** and **Ask the agent** are off by default; turn them back on from **Choose what to show**.
- Manual steps no longer appear under Needs you or in the details card. They stay on the **Manual steps** page in the sidebar rail, which now has the **Sign in to all** button.

## 2026-11-21 — Release retries ignore runs from other branches

- A release started from another branch no longer replaces main's pending release or gets retried, and the catch-up checks look only at runs on main. A branch fast-forwarded onto main no longer gets a second release run.

## 2026-11-21 — Pin from more places, reopen archived threads, and see what needs you in the title

- Pin or unpin the open thread from a button in the chat header, and pin from a sidebar row on hover or focus. Select several threads and choose **Pin (N)** to pin them in the order you selected them. On mobile, the thread screen's header has Pin and Unpin.
- The window or tab title starts with how many threads need you, like `(3) Fix login - T3.CodeShip`, and drops the number at zero. It shows whatever your notification settings are.
- Press `mod+alt+shift+e` or choose **Reopen last archived thread** in the command palette to unarchive the most recently archived thread on any connected machine and open it.

## 2026-11-21 — Recovered commands are matched by their recorded identity

- After a restart, a command run by the agent is recognized by the identity its wrapper recorded at launch, so setting the system clock back can no longer make Stop signal an unrelated process. A command from an older version is reported lost and left running.

## 2026-11-21 — Release builds install only locked versions, before signing

- Release builds of the desktop app, its Windows server sidecar and the CLI archive install exactly the dependency versions in the repository's lockfile and fail on any it does not hold, instead of resolving new versions from the registry while building a release.
- Those installs now finish before any signing certificate or key reaches the build machine, and signing works only on what they staged.
- The Electron each release ships is downloaded while staging and checked against the SHA-256 that the locked Electron version lists, so packaging never downloads it with signing credentials loaded. When Electron's own install download did not finish, its fallback download is checked the same way.
- Code that runs while a release is signed gets only the environment it needs, and the relay tracing token reaches only the CLI executable build. A relay tracing token that ends in `=` keeps it.
- Dependency installs during a release build get only an allowlisted environment, without signing, notarization or registry credentials, and each platform's build receives only its own signing secrets.
- Each signing step deletes every certificate, key and keychain it or electron-builder made when it ends, even when one removal fails, and electron-builder starts from a fresh tool cache, so the checks that run the app afterwards never find them. Packaging still runs on the build machine that holds the signing material.

## 2026-11-21 — Start a worktree from a branch that exists only on the remote

- Creating a worktree on a new branch from a base that exists only on the remote, such as a branch pushed from another machine and never checked out here, now starts from the remote copy instead of failing with "git worktree add failed".

## 2026-11-21 — Relay install tests run on Windows

- The relay client install and version-selection tests build every path with the Path service and the host's PATH delimiter, so they run on Windows hosts instead of being skipped.

## 2026-11-21 — Auto mode review target keeps only supported options

- Auto mode's independent review target now lists only the options its model currently offers, so a stored option such as Codex `serviceTier` no longer makes the review delegate fail with "Unknown option".

## 2026-11-21 — A provider that stops answering no longer blocks new chats

- When a provider process sends nothing for the whole time a chat waits for it to start, CodeShip stops that process before the chat retries, so the retry and later chats start a new one. Before, a stuck Codex process failed every retry and every new chat on that account with "The provider did not load the conversation within 5 minutes" until the app restarted. A process still sending events for other chats keeps running.

## 2026-11-21 — A landing reads real git history and refuses marked files

- The landing turn, its checks receipt, the pre-push hook, `check:changed` and the upstream sync read git history past replace refs and grafts, so an invented ancestry can no longer let a push move main past a commit it never held.
- A landing and a checks run refuse files marked assume-unchanged or skip-worktree, whose edits `git status` hides. A rebase that conflicts is aborted, a worktree in a stopped rebase is refused, and the upstream sync counts a push whose reply was lost as landed when main holds it.

## 2026-11-21 — Commits no longer run knip beside check:changed

- The pre-commit hook ran `knip:check` on every commit that touched code, outside the memory budget that `check:changed` shares across a repository's worktrees. Each knip pass takes about 7 GB, so agents committing in several worktrees at once could use up a machine's memory. The hook now formats and lints the staged files only. `check:changed` still runs knip within that budget, and the standard landing on main (`landing-turn.cjs land`) runs `check:changed`. No change to the app.

## 2026-11-21 — Every checkout runs the tracked push gate again

- The machine configuration listed its Git settings twice, so only the second list applied and the machine check stopped pointing `core.hooksPath` at the tracked hooks in `.vite-hooks`. One list now holds both settings, so the check sets the hooks path and the one-day prune window on every machine.

## 2026-11-21 — Organize tasks into folders from Scheduled

- In **Scheduled**, open a task’s menu and choose **Move to folder** to file it in an existing or new folder. You can also create an empty folder from the **Scheduled tasks** page.

## 2026-11-21 — Search the release history offline

- On web and desktop, Release notes opens with the ten newest entries. Page through older changes or search the full history by date, title, or text, including offline.
- Pasting a file to restore a draft attachment no longer shows an error after the file is restored. If the draft rejects a duplicate or reaches its attachment limit, the error follows your language setting.
- The browser profile and device preview guides now point to **Settings → Browser & devices**.

## 2026-11-21 — Renew unattended provider credentials from 1Password

- CodeShip rereads credentials from Linux 1Password service accounts and applies rotated tokens after the provider's live sessions close. If the vault read fails, the provider keeps its last working credential.

## 2026-11-21 — Use 1Password tokens for MCP servers

- In a Claude or Codex MCP server's settings, point **Bearer token variable** at a provider variable backed by Secrets. New provider sessions use it for servers that accept bearer tokens.

## 2026-11-20 — Automatic desktop updates wait for chats on the WSL server too

- Automatic updates check at the scheduled local time and when a retry is due. Before installing, the desktop app confirms every server it runs, including one still starting in WSL, has paused scheduled starts and reported its work. It retries if a server cannot confirm, even after the chat deadline. A rolled-back or unapplied release waits for a newer release to become due.
- **Update everything** includes desktop apps whose primary server runs in WSL.

## 2026-11-20 — A desktop preview tab's viewers and recordings no longer fight over its screencast

- When a viewer and a recording streamed the same desktop browser tab, each one's screencast settings replaced the other's: a scrolling viewer shrank the recording's frames to half size and lower quality, and a settled viewer's size kept capping the recording. The tab now runs one screencast at the best quality and largest size any streaming session asked for, and re-merges when a session starts, stops or closes.
- Frames now reach only the sessions that are streaming, so a viewer paused during a screenshot or a recording session no longer receives and acknowledges another session's frames.

## 2026-11-20 — Stopping a Windows command's process tree always says when its first process started and ended

- When T3.CodeShip stops a command on Windows together with what it started, a process that took the first process's id after that process ended was in some cases still taken for it, and its children ended. This happened when the command's process had been seen to exit but the stop did not pass that moment on, and when the stop could not read when the first process had started. The command runner and the process worker now pass the moment they saw the first process exit, and every stop must state both when the first process started (or that this is unknown) and whether it ended, so a new caller can no longer leave either out.

## 2026-11-20 — The server test suite runs on Windows in CI

- Every CI run that touches the server now also runs its tests on Windows, in eight shards beside the Linux ones. Maintainers: the manual Windows Tests workflow is gone; its lane is the `Test Server Windows` job in `ci.yml`.
- Fixed on the way: a Grok or other ACP agent started through a `.cmd` launcher on Windows never received its input, because the session started it detached. Windows sessions now start it attached and still stop its whole process tree.
- Tests that emulate a POSIX host or need an executable shebang script skip themselves on Windows instead of hanging for two minutes each.

## 2026-11-20 — A chat that cannot read Claude's settings says where and how

- When a chat cannot start because Claude's settings could not be resolved, the failure now names the step (settings files, account worker, `--settings` check or organization policy) and the kind (timeout, could not start, non-zero exit, unreadable output or SDK error) instead of one generic sentence. It never includes settings, launch arguments, command output or other raw error text.

## 2026-11-20 — Turn items stop storing values their columns already hold

- Maintainers: a stored turn item no longer repeats its id, thread, run, node, provider ids, parent, ordinal, type, status and update time inside its JSON, since the row's columns hold them; every read puts them back. A resumable migration (098) converts existing rows in steps, and a test proves the rebuilt payload equals the original. The database and snapshot reads carry less data per item. No change to the app's behavior.

## 2026-11-20 — The machine check compares each machine's Node with the project's pin

- `machine-config.json` now declares `toolchain.node` as `package.json`, so `node ~/.agents/tools/machine-config.mjs check <checkout>` reports when a machine runs another Node than `engines.node`, and names the binary that answered. It now reports the mismatch before anyone runs `check:changed`, which refuses to run on the wrong Node. Zoro-PC, where CodeShip is developed, is now listed under `machines`, so the daily check of its checkout no longer reports it as unknown. No change to the app.

## 2026-11-20 — Storage cleanup reports a failed unmerged-work check instead of "not integrated"

- When Git could not count a worktree's unmerged commits (an unreadable branch, a damaged worktree, a timeout), storage cleanup treated it as one unmerged commit and kept the worktree with a misleading reason, logging nothing. The worktree is still kept, but the cleanup report now shows it as failed with Git's detail, and the failure is logged.

## 2026-11-20 — Use 1Password credentials with agent providers

- In **Settings → Secrets**, add a 1Password source and choose which fields to supply to Claude, Codex, or another provider. Linux hosts can use a read-only service account for unattended runs with an administrator grant for each field.

## 2026-11-20 — Shared schedules keep their fallback models

- Shared tasks carry their ordered fallback models when CodeShip syncs them between connected machines. A machine that already has the current task can fill in a missing fallback list from a complete copy.

## 2026-11-20 — Plain-language descriptions for scheduled tasks

- Add a description in a task’s editor to see its purpose on the Scheduled tasks page. Shared tasks carry the description across machines.

## 2026-11-20 — Completed scheduled threads settle automatically

- CodeShip settles threads started by a scheduled task after a successful run when no work is pending. You can turn this off in **Settings → Threads → Auto-settle**.

## 2026-11-20 — Settling and cleanup see commits a rewound default branch no longer holds

- The check for unmerged work trusted its last copy of the remote's default branch, and fetched a fresh one only after that copy showed commits ahead. When the remote's default branch had been rewound, the old copy still held a branch's commits, so the check counted none and settlement or cleanup could remove a worktree whose work was no longer on the default branch. It now fetches the default branch first, within the same 10-second limit, and counts against the result.

## 2026-11-20 — Client tests no longer depend on the machine's language

- Maintainers: the snooze-menu and usage-limit banner tests failed on a computer set to a non-English region, because they expected English dates and times from the system's own format. Web, desktop, mobile and client-runtime tests now start with English and US formatting active and a Ukrainian system locale, so they pass on every machine, and a new test that relies on the system's format fails everywhere, CI included.

## 2026-11-20 — Delegated tasks on linked machines survive a restart mid-launch

- A task delegated to a linked environment is recorded before its chat starts there, so a restart or lost reply no longer leaves a chat running on the other machine that nothing follows. A launch that never happened fails the task instead.

## 2026-11-20 — A command-runner test no longer waits forever for a file that already exists

- Maintainers: the command-runner tests could hang for two minutes under load while waiting for a file their command had already written, because the wait reported only changes from a baseline it read after the file appeared. It now looks at the file on a short timer. No change to the app.

## 2026-11-20 — A Windows command whose launcher fails after its wrapper started is no longer reported unstarted

- On Windows, when the launcher exited with an error or ran past its time limit after it had already started a background command, T3.CodeShip told the agent the command did not start and forgot it, while the command kept running with nothing watching or able to stop it, and an agent that retried ran it twice. The command is now watched and stopped like any other once the launcher printed its process id or the command's own process wrote its pid file.

## 2026-11-20 — A landing's tests may run as long as its lease allows

- The checks a landing runs under main's landing turn no longer stop their test step at one hour while the turn's lease lasts three. The test step now gets what the lease has left, less twenty minutes for the other checks and the push, so a slow day no longer fails a landing with nothing broken, and a landing still ends before its lease expires.

## 2026-11-20 — Checkouts clean up leftover git objects after a day

- Every machine's CodeShip checkout now deletes unreachable git objects after one day instead of two weeks, so automatic git cleanup can keep up with the objects agent worktrees, rebases and checkpoints leave behind. Before, a checkout could collect over 200,000 of them (2 GB) while cleanup only warned.
- Maintainers: `vp run check:changed` and the push gate no longer write the files of your uncommitted work into the repository as loose git objects just to compute a tree id. Every pass used to leave unreferenced blobs and trees behind.

## 2026-11-20 — The default branch comes from the repository's main remote, not only one named origin

- In a repository whose only remote has another name (for example `github`), a branch named `main` that was not the remote's default branch was treated as the default branch, so the unmerged-work check counted 0 commits and its work could be cleaned up as merged, while the real default branch was not recognized. Status now reads the default branch from the same main remote the rest of the unmerged-work check uses.

## 2026-11-20 — A replayed chat launch no longer prepares a worktree twice

- Replaying a launch while its workspace preparation was being retried could create a second worktree, or fail the run because the branch already existed. A launch, its replay and a retry now share one preparation per run, and a replay reuses the worktree the run already has.

## 2026-11-20 — Stopping a Windows command spares a program that took its process id

- When T3.CodeShip could not read when a background command's process started on Windows, stopping the command could end an unrelated program that had taken that process's id once the command ended, along with everything that program started. The stop now takes a program under that id for the command only if it started between the command's launch and the moment the launch returned, give or take a tenth of a second and allowing for a clock change in between, and never once the command's process was found gone, right after its launch or by a restarted T3.CodeShip. A start read that finds a program started after the launch no longer ties the stop to that program, and a restarted T3.CodeShip that finds under the id a program started more than a second outside that time reports the command lost. A command whose PowerShell ended before it started the command now fails to start with that reason, and one whose PowerShell ended right after is reported lost at once when another program holds its id, instead of looking like it still runs.

## 2026-11-20 — A clock change no longer makes a running command look lost

- Background commands are now recognized by their start in ticks since boot on Linux and by the creation time Windows stored, instead of a start time derived from the wall clock. A clock change after a command started no longer reports it lost or leaves it running unwatched, and on Windows a stop still reaches what the command started.

## 2026-11-20 — A thread opened as a reply streams in stays at the end

- Opening a running thread just as a new reply arrives no longer jumps the timeline to the top and stops following new replies, on web, desktop, mobile and the guest page.

## 2026-11-20 — Chats stopped by a rejected login continue once the account works

- A chat that stopped because its account's login was rejected continues on the same account once that account reads signed in again (after a sign-in, another chat's answer on it, or a restart), when **Resume when the limit resets** is on, including when the login was only unreadable for a moment. It sends the message again when the agent did no work and asks it to continue otherwise. **Resume** in an empty composer now also continues such a chat by hand once its agent had started working.
- Moving a chat whose login was rejected before any work to another signed-in account works again; the server had refused that continuation. Claude's sign-in hint now says to resume the chat, or send the message again, instead of starting a new one.

## 2026-11-20 — Settling and cleanup keep commits the default branch does not hold

- A Git failure could still make the check count no commits, so automatic settlement could settle a thread whose commits had not reached the default branch. The check counted commits only when the branch status showed some ahead, and status also shows none when Git cannot compare the branch; and a worktree whose `.git` Git no longer recognizes, such as one with a damaged `HEAD`, read as holding no repository. Now both report that the worktree could not be checked, and the thread stays active until a later check succeeds.
- A worktree checked out on a commit instead of a branch now has its commits counted against the default branch; before, it counted none. In a repository without a default branch, the check now says it could not count them. A merged pull request clears the count only when its host reports the pull request's last commit, that commit is the one checked out, and the pull request merged into the branch the worktree's branch was cut from, usually the default branch.
- Untracked files and changes inside submodules count as uncommitted work even where the `status.showUntrackedFiles` or `submodule.<name>.ignore` setting hides them, and each untracked file in a new folder counts on its own instead of the folder counting once.
- Automatic settlement settled a thread whose open pull request lacked commits made after its last update. Now T3.CodeShip pushes those commits to the pull request first, or keeps a thread you never wrote in active, and the thread settles once the pull request has every commit.
- Automatic settlement also settled a thread whose pull request was closed even when the worktree had commits or changes made after it. Such a thread now stays active, without a new pull request, until that work is shipped or discarded.
- A commit counted as merged when the default branch held a change that matched it except for whitespace, such as another indent, even though merging the branch would still change the default branch. Storage cleanup could then remove the only copy of that worktree's version. Now a branch counts as merged only when merging it would leave the default branch unchanged, which still covers work that reached it by cherry-pick or rebase.

## 2026-11-20 — Release notes merge an edited entry by entry

- Maintainers: when a rebase or merge of `docs/release-notes.md` meets an entry the incoming side edited, retitled, redated or removed, the merge driver now keeps that change and puts the other side's new entries around it by date. It still leaves the file to git's text merge when both sides changed existing entries, and when it cannot place a new entry or tell it apart from the other side's entries. Before, git merged the whole file as text in that case, so a branch whose later commit reworded its own entry could conflict with shipments that had landed meanwhile, and its landing then failed after it had waited for its turn. No change to the app.

## 2026-11-20 — Stopping a process tree on Windows no longer ends a program that took a process's id after the stop looked

- When T3.CodeShip stops a command, an agent's CLI or a worker on Windows together with what it started, it now opens each process it found, checks that it started at the moment the stop's look at the system saw, to the microsecond, ends it through that open handle and waits until it has ended. Before, it ended each one by its process id, so if a process exited and Windows gave its id to a new, unrelated program after the stop looked, that program was ended instead. The stop keeps every process it ended open until it is done, so their ids cannot pass to another program while it looks again for what they started. A program under the first process's id is taken for that process only if it started within a tenth of a second of the moment T3.CodeShip launched it, where a second was allowed before, and never once T3.CodeShip has seen that process end; when T3.CodeShip does not know the launch moment, it leaves alone a program under that id that started before the command did. If a process T3.CodeShip still counts as running has in fact exited, the stop ends nothing more under its id, still ends what it had already found that process started, waits up to 5 seconds for the exit to be reported, and then ends only what that process started before the earlier of its reported exit and the moment the stop saw it gone, so a missing report no longer leaves that unbounded. Each round of the stop ends the processes it finds together and waits at most 5 seconds for them. A process that already ended still counts as stopped, also when the program that took its id is one T3.CodeShip may not open. A process that cannot be stopped or still runs 5 seconds after its round ended it, and a tree in which the sixth look still finds new processes, is reported as an error once the rest of the tree is stopped, and the next stop of that process tries again, also on each process the failed stop found but did not end and on what those started, while it still runs with the start that stop saw. A stop cut short still passes on each process it already knew it could not end, and that it saw the first process gone.

## 2026-11-20 — On Windows, stopping a process no longer ends an unrelated program that took a reused process id

- Effect's process kill on Windows (`taskkill /T`) ended descendants by id from a snapshot, so a program that took a descendant's id in the meantime could be ended. It now ends only the process it started, and the checked process-tree stop that already follows ends its descendants.

## 2026-11-20 — Commands whose process check failed are re-checked

- A background command whose process identity could not be read when the server picked it up is now checked again on later passes. If another process has taken its pid, the command is reported lost instead of showing as running until its deadline.

## 2026-11-20 — Added Codex accounts keep their own sign-in

- A test now checks that chats on an added Codex account start in that account's own folder. Version 2026.1116 could run them under the default Codex login, which left a resumed chat waiting until it failed.

## 2026-11-20 — Push gate stays on after install

- Installing dependencies no longer repoints Git's hooks at generated shims, so the checked push gate on `main` keeps running in every checkout.
- Development and testing notes that lived only in agent memory are now in the docs.

## 2026-11-20 — Landings refuse a local merge rule that breaks the release notes

- Maintainers: a landing now stops before it waits for its turn when the checkout's own git attributes give `docs/release-notes.md` another merge than its merge driver, and it names the file to fix. Such an attribute in `.git/info/attributes` outranks the repository's own, so every rebase joined two entries without the blank line between them, and the landing failed its format check only after it had waited for its turn and run its checks. `vp i` warns about it too. No change to the app.

## 2026-11-20 — Landings wait through a passing network failure

- A landing that waits its turn for `main` no longer ends when one look at the landing lease meets a passing network or sign-in failure. It says so and tries again, and gives up when the failures go on for ten minutes or its six-hour wait runs out. A failed step that does not reach GitHub, such as writing the lease commit, still ends it at once; a failed call to GitHub is tried again even when a local git setting causes it. A landing that could not fetch the current holder's lease no longer takes the turn from that holder. A take of the turn that reached GitHub although git reported it failed or ran out of time now counts as taken instead of leaving the landing waiting hours for its own turn to expire, and one GitHub refused is reported instead of waited out. Each lease check gives up after a minute instead of hanging, and a landing that cannot give its turn back says so.

## 2026-11-20 — Thread creation retries survive a removed provider

- When an agent retries a thread creation that was already accepted, it gets back the thread it created even if that thread's provider instance has since been removed.

## 2026-11-19 — A held upstream sync resumes after upstream moves on

- Maintainers: `node scripts/upstream-sync.ts begin` on a sync branch a held run pushed now reports `resumed` and keeps the upstream that branch merged, also when upstream has new commits since. It used to start a second upstream merge on top of the resolved one.
- Maintainers: when `node scripts/upstream-sync.ts land` merges a main whose newest release-notes entry is newer than the sync's entries, the sync's entries now take that date, so the notes it puts on top stay newest first. Before, the release-notes check rejected them. When the new date would repeat a heading, `land` holds on the release-notes conflict instead.

## 2026-11-19 — Follow-ups to the T3 Code update

- On Windows, when a spawn helper fails, stopping the commands it started now times each command from its own start rather than from when it was queued. This narrows the chance that a process started meanwhile by a reused process id is stopped with them. A tree stop that fails or cannot start is now logged, and no longer falls back to ending the command by a process id that may already name another process. When a command's launch fails, or its spawn helper fails before it starts, its output now ends and its pending input writes fail, and input written or ended after the helper has let a command go fails at once. A command cancelled through its abort signal now reports the cancellation and is stopped with the signal it asked for, as Node does. A command reports that it closed only once its output has ended, also when its spawn helper fails.
- Where commands start through spawn helpers (on Windows, and on Linux without GNU `env -C`), a command still running when the server shuts its spawn helpers down can still receive input, be stopped and report when it exits. A command whose output is closed after it exits, while a process it started still holds that output, now finishes instead of keeping the server running.
- Maintainers: the lint rule against two tests with one title now recognizes `@effect/vitest`'s `layer`, and aliases of its `it` such as `it as effectIt`, only where the name resolves to that import as a value. A local helper or parameter named `layer` no longer opens a describe block, and tests written with an aliased `it` count. The rules that prefer `Effect.catchTags` and `Effect.fn` likewise no longer miss a call beside a local type named like the import.
- Maintainers: when `node scripts/upstream-sync.ts begin` resumes a held sync branch that lacks the current main, it now fetches and merges main in as one of the run's merges, dating the sync's release-notes entries as `land` does, and prints the files left to resolve. Before, a branch held on a conflict with main had to be merged by hand, which skipped that dating and failed the release-notes check. If that merge is aborted instead, `land` merges main again rather than trying a push main refuses.

## 2026-11-19 — Updates from T3 Code

- A first run now opens one Welcome page instead of a three-step wizard.
- Kiro joins the providers, and Claude Fable 5.2 is in the model picker. The picker checks for new models when it opens, and you can @-mention a model in the composer to name it for the agent.
- A stopped chat resumes its provider session where it left off, `/clear` starts a fresh session in the same chat, and a scheduled task can run in one chat with a fresh session each run.
- Agents can restyle T3.CodeShip with theme colors and CSS, and other apps can use T3.CodeShip through MCP: run **Use T3.CodeShip in another app (MCP)** from the command palette.
- The computer stays awake while agents work (**Keep awake while agents work**, on by default), and you can send a message while its attachments still upload.
- T3 Connect asks you to approve each new device, and an agent's sign-in can be approved through T3 Connect instead of a code.
- Cursor usage and limits come from the Cursor account the Cursor agent signs in with, a `CURSOR_API_KEY`, or a token you give for limits. The **Enable Cursor usage** prompt and its macOS Keychain access are gone, and a machine with only the Cursor CLI's login shows no Cursor usage.
- Pull request comments can be added to the chat, and watched pull requests react to check suites and host events instead of waiting for the two-minute sweep. GitLab reviews can request changes, and a merged merge request can be reverted.
- In Ukrainian, the mobile app also translates the message of its alerts for an archived project, a draft or pending task being discarded, triage that could not start, and a server that could not be deregistered.
- A subagent's thread settles when its parent thread settles, is archived or is deleted, even with automatic settlement turned off, and never opens a pull request for its work.
- Maintainers: `vp run typecheck` and `vp run check:changed` print only Effect's errors and warnings. Its suggestions, which numbered several hundred after this update's Effect upgrade, stay in the editor.

## 2026-11-19 — Automatic updates run daily on desktop and background servers

- Set **Automatic update time** in **Settings → Maintenance & about → Updates**. It defaults to 03:00 in the machine's time zone. If a newer release was published by that time, the machine installs the newest available release.
- Desktop and background servers give active chats time to finish and pause new scheduled starts if needed. A desktop app with chats running all day can now update, and interrupted chats resume after it restarts when **Continue threads after restarts** is on (the default).
- An automatic update that fails is tried again after 15 minutes, then less often, up to every six hours, also across restarts.

## 2026-11-19 — The upstream sync checks against its own base

- Maintainers: `node scripts/upstream-sync.ts check` runs the sync's `check:changed` against the base in the run's state file, with the 3600 s step timeout, so a held or hurried run no longer types a narrower range that skips files only the upstream merge changed. The scheduled task and the upstream-sync skill use it. No change to the app.

## 2026-11-19 — A helper in a linked environment can get its own worktree

- `delegate_task` with `isolation: "worktree"` and a linked environment as target now starts the helper in a new worktree there, branched from the commit your thread's checkout is on, instead of refusing. The commit has to be pushed so the other machine can fetch it; an unpushed one is refused with a message naming it. The helper's worktree is cleaned up with its thread there, as for a helper on this machine.

## 2026-11-19 — A daily scheduled task refused for a usage limit runs when the allowance returns

- A fixed-time scheduled task that catches up missed runs used to lose its whole day when its account was out of usage at its time. It now waits and runs once when the allowance returns, unless its next time comes first. Interval tasks are unchanged.

## 2026-11-19 — Windows Git driver checks

- The Git driver tests use local repositories to check SSH errors, nested paths and submodule checkouts on Windows. Related tests run in separate files within the existing time budget.

## 2026-11-19 — Fresh runs can switch providers when usage runs out

- A new chat or scheduled run can start on another provider when its primary provider has no room. Scheduled tasks can set ordered model alternatives and show which model last ran and whether a usage limit caused the switch.

## 2026-11-19 — Chats keep running during provider sign-in

- Claude, Codex, Cursor, and Antigravity browser sign-in keep chats on their current account until the replacement login is saved. Canceling or a failed save leaves those chats running.
- ACP agents that change credentials in place ask you to finish active work on the shared account before signing in.
- A separate sign-in history preserves timing, outcome, and session counts when the general server trace rotates.
- Codex uses the exact account folder set in `CODEX_HOME` for both chat continuation and usage history, including folder names that end in a space.

## 2026-11-19 — Environment tools can manage banked usage reset preferences

- Agents can read and set whether CodeShip redeems banked usage resets and how long it waits for a plan reset. Changes apply locally unless the agent explicitly requests sharing. A regression check requires read and update support for every shared preference or a documented exception.
- On Windows, the verification suite now handles escaped attachment paths, checks Claude settings against Windows filesystem behavior, and uses the simulated machine's paths in device evals.

## 2026-11-19 — A refused delegation on a machine short of memory points to a linked machine

- When `delegate_task` is refused because this machine is short of memory and a reachable linked machine has full access, the message now names it and its `environmentId` and says to delegate there with `target.environmentId`. Before, it always said to do the work inline, which kept heavy work such as test runs on the machine that was out of memory. Without such a machine, the advice is unchanged.

## 2026-11-19 — Attachment preview browser tests stop failing on a loaded machine

- Maintainers: the browser tests wait up to 10 seconds, not 1, for rendered output, and each may run 30 seconds, not 15. `AttachmentFilePreview.browser.test.tsx` failed 1 to 4 cases on a busy machine because pdf.js and the office workers outlasted those limits, which kept any change that selects the file from landing. No change to the app.

## 2026-11-19 — A Git failure no longer makes unmerged work read as none

- Settling a chat checks whether its branch has work the default branch lacks. Before, a Git failure while looking up refs (an unreadable ref store, a timed-out command) looked like "no default branch", so the check counted 0 and the chat settled or the settle dialog stayed quiet. Now the check fails and reports that it could not be checked, as it already does for other errors. A repository with no base to compare with still counts 0, and the branch status display is unchanged.

## 2026-11-19 — Main takes only changes whose checks passed, on Windows too

- Maintenance only, with no change in the app. A push to the fork's `main` is refused unless the lander holds the landing turn and `vp run check:changed` passed for exactly the files pushed, compared with the commit `main` is at. Each passing run records what it checked, and the tracked pre-push hook, which a checkout runs once the machine check sets `core.hooksPath`, refuses a push without that record. `landing-turn.cjs land` refuses to start in a worktree with uncommitted or untracked files, whose pass could not cover the commit it pushes.
- `vp run check:changed` passes on Windows. The agent context budget measures the Windows tool list, which adds the Visual Studio tools, beside the one other systems get, and test fixtures give Git `/dev/null`, which Git for Windows reads as its null device, and name only folders Windows can create. A list of changed files too long for one Windows command line runs in several steps. Its Node version check allows a loaded Windows machine more time to start Node. The lint rule that refuses an early return on the host platform also finds one on the shared host flags such as `isWindowsHost`, and leaves setup and cleanup hooks alone.
- Every push to the fork's `main` also runs `check:changed` on a GitHub-hosted Windows runner, so a change landed from macOS or Linux meets the Windows tests too.

## 2026-11-19 — Auto stops offering a model its account's login refuses

- When a Codex account's ChatGPT login refuses a model it lists (`The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account`), that model is now held on that account for a few hours, like a model-scoped usage limit. Auto's reviewer and the models it offers then come from another account that can run the model. Before, the refusal was recorded as a plain error, so Auto kept naming the same account and every review on it failed at once.

## 2026-11-19 — Codex installation tests cover native launchers again

- The Codex installation tests tell a native `volta-shim`, `mise` or `aqua-proxy` launcher apart from a script launcher again, and check both sides of the rule for a native Codex: with its code-mode host beside it, it is used; without it, the managed download replaces it. Since every test fixture became a script, losing either rule would have gone unnoticed. No change to the app.

## 2026-11-19 — Release notes keep their order when a rebase meets another shipment's notes

- Maintainers: when a rebase or merge meets new entries on both sides of `docs/release-notes.md`, a merge driver now places the other side's new entries by date. `vp i` sets it up, and the landing turn uses it on every machine. Before, git could splice an entry into the middle of another one's lines, or leave a conflict, so a landing failed its format check after waiting for its turn. An entry that was edited, dropped or reordered still merges as text. No change to the app.

## 2026-11-19 — Claude loads only the shared skills its own skills folder picks

- When a Claude account's skills folder links skills from `~/.agents/skills` itself, as a machine setup does for the shared skills it switches on, T3.CodeShip no longer adds the whole shared folder to Claude sessions. Before, every Claude session also listed the shared skills that folder leaves out, which cost context and let them be invoked. The composer's skill list follows the same rule. Without such links, Claude still gets every skill in `~/.agents/skills`, as before.

## 2026-11-19 — Monitoring shows where your chats' time went

- A new **Monitoring** page analyzes every settled chat: how its lifetime split between the model working, commands, tools, approvals, the queue, usage limits, helpers and waiting for you; its runs, failures, tokens, cost, cache reuse and how often it was reopened; and its weak points, such as slow, repeated or failing commands, usage-limit stops, restarts and long queues, each with advice. It ranks weak points across chats, groups shell commands by step (install, build, test, ship and so on), shows a daily trend and breakdowns by project, kind and model, and opens a deep dive for one chat with a timeline of its runs and helpers. Commands show as you would type them, without the shell wrapper, and steps started by a helper carry the helper's name. It updates by itself whenever a chat settles. Open it from the sidebar, the command palette or, on mobile, Settings.

## 2026-11-19 — Auto offers and runs every account's models

- In **Settings → Providers & models → Models**, a provider's coordinator model list under **Auto mode** now offers the models of every account of that provider that can run on this machine, each with that account's own custom and hidden models. Before, it listed only the first account's models, so a model only another account offers, such as GPT-6.2-Astra on a ChatGPT-connected Codex account while the managed Codex CLI is too old to be offered it, could not be picked.
- A new Auto thread now starts on the first account in the provider's account order that can run in its project and has its coordinator model, under the model id that account lists. Before, it started on the first enabled account whether or not it had the model, was signed in or was turned on for the project, so with account switching off, such a thread failed to start.
- The coordinator model list also offers the models of a provider whose accounts all report a warning, such as a Codex account whose model list did not load in time, since Auto still runs on them.
- When a new thread's Auto default is out of usage on its account, another account of that provider now counts as able to take the thread only when it offers that model and its provider check did not fail, the same as for an Auto fallback model. When no other account can run it, the thread now switches to the fallback model, if that can run, instead of waiting for the reset. Manual-step chats and a default model inherited from another machine also skip accounts whose provider check failed.

## 2026-11-19 — A turn whose worktree folder is gone no longer breaks checkout moves

- Moving a checkout while a turn names a worktree folder that has since been deleted failed with a git error. A folder that is gone now counts as no repository, so the move proceeds.

## 2026-11-18 — Node rows in the state database no longer repeat their columns

- About 800 of a node's 1.3 KB stored payload repeated ids and status that its row's columns already hold. New nodes store only the rest, reads put the values back, and a startup migration converts existing rows in steps while the server answers requests.

## 2026-11-18 — Dates and numbers follow the chosen language everywhere

- A few dates and numbers (access times in Connections settings, message times and snooze pickers on mobile, pull request additions and deletions) were formatted with the device's default locale, so a user who chose Ukrainian on an English system saw US formatting, and desktop always did. They now follow the chosen language, and a new `t3code/require-formatting-locale` lint rule fails client code that formats without a locale. Widget text stays in English formatting to match its copy.

## 2026-11-18 — `vp test run` inside a package uses the repo test settings

- Running `vp test run <files>` from `scripts/` or a package folder now loads the repo's test settings (60 s timeouts, fake-timer list, no retries) instead of Vitest defaults, so a test no longer passes or fails by how it was started. A check fails when a package's test script has no config beside it. No change to the app.

## 2026-11-18 — Finished subagents and delegated chats settle once their parent has the result

- A subagent, or a chat an agent handed a task to with `delegate_task` on this machine, now settles as soon as its parent has its result, as a task delegated to another machine already did. Before, it settled only after three days of inactivity, so finished children stayed active in the Agents list. One whose task failed or was interrupted, or that is waiting, queued, working again or still running background work, stays active, and a settled subagent its parent picks up again returns to the active list. This applies even with automatic settlement turned off. Children that had already finished settle at the first check after the update, at the time they finished.
- A subagent or side chat working in its parent's worktree now leaves that worktree to the parent: settling it no longer runs the project's settle action there, and the parent's unmerged work no longer keeps it active or opens a pull request from it.
- Maintainers: these settles carry the command id prefix `server:settle-delivered-child:`, and their `settledAt` is the time the child finished, so measure how long settling took from the `thread.settled` event's time.

## 2026-11-18 — Cleanup removes a worktree whose work reached the default branch under other commits

- Storage cleanup now removes a settled thread's unchanged worktree when its changes are already on the default branch, even if they got there by cherry-pick or a rebase shipped from another worktree. Before, only a worktree whose commits were themselves on the default branch was removed, so such worktrees piled up. The unmerged-work warning when settling a thread uses the same check, so it no longer counts those commits either.

## 2026-11-18 — Storage cleanup reports freed space and broken checkouts correctly on Windows

- On Windows, the storage cleanup report showed 0 bytes for every removed worktree, because Node reports no allocated blocks there. It now counts file sizes, so the freed space is right. A checkout whose `.git` file names a missing folder is now also treated as no longer a repository, as on other systems, so cleanup keeps it instead of reporting a Git error.

## 2026-11-18 — Script tests fit their time limit on a loaded machine

- The `scripts` cache test and Knip schema test each ran several slow subprocess steps in one test, 50 to 70 s on a busy machine against a 60 s limit. Each behaviour is now its own test with its own budget. No change to the app.

## 2026-11-18 — Full test suites share check:changed's machine budget

- `vp run check:changed --suites <package dir>` runs a package's full test suite on the same machine-wide slot budget as the fast checks, so suites started together no longer oversubscribe the cores and time out. Upstream syncs use it and, after landing merges main, recheck only what main added. No change to the app.

## 2026-11-18 — Lint rejects two tests with the same name in one file

- A merge that kept both sides of a test file could leave two tests with one name, and Vitest reports them together so a stale copy hid. The new `t3code/no-duplicate-test-title` lint rule fails a file with two same-named tests in one describe block, including `it.effect` and `it.live`, which the built-in rule skips. No change to the app.

## 2026-11-18 — Upstream syncs check conflict resolutions against both parents

- The upstream-sync skill now has every conflict resolution diffed against both parents, tests run through each package's own script with failures compared on the base, and protocol literals kept as upstream wrote them. No change to the app.

## 2026-11-18 — Server file locks always release

- The Claude and Codex config locks and the ChatGPT session lock now go through one helper that releases with no arguments, so a lock taken for a copy or an update is freed when it finishes and the next edit no longer waits for it to time out.

## 2026-11-18 — Background git work is counted and a run past its budget is logged

- The pull request refresh and the thread settlement sweep now count the git processes they start, and the server log records a warning with the count when a run passes 150. On Windows each git process blocks the server for about 130 ms, so a sweep that starts to fan out again shows in the log instead of freezing the app. No change to what either sweep does.

## 2026-11-18 — check:changed shows what a timed-out step printed and bounds its test step

- A `check:changed` step killed at its time limit now prints the output it had produced, so a hung run names where it stopped. The test step grows by 2 minutes per selected file up to one hour, or stops at `--timeout` / `CHECK_CHANGED_TIMEOUT` when you set one, so a sync-sized diff that selects every test file no longer runs for hours; it also says so and points to the packages' own test scripts. No change to the app.

## 2026-11-18 — Test runs from several worktrees no longer overload the machine

- Vitest started about one worker per core in every test run, so a machine with several chats testing at once ran several times its core count in workers. Every Vite config now takes its worker cap from `scripts/lib/test-workers.ts`: 2 locally, every core in CI, and `T3CODE_TEST_MAX_WORKERS` overrides both. A test checks that each config sets it. pnpm also runs at most 2 install scripts at once. No change to the app.

## 2026-11-18 — Landings on main take turns

- Landing on main now takes a turn: the lander holds a lease on the remote while it rebases, runs the checks and pushes, and a push without it is refused. A landing no longer reruns the full checks each time main moves, and its check run gets free slots before other runs. No change to the app.

## 2026-11-18 — The relay install tests pass on Windows

- The relay client install tests built lock paths with slashes that the Windows filesystem hooks never matched, and checked the simulated Linux executable bit on NTFS, which cannot hold one. They now build paths with the host's path rules and model the simulated platform's executable bits themselves, so the contended-lock, legacy-lock and staging cases run the same on every host. No change to the app.

## 2026-11-18 — The Codex installation tests run on Windows

- The tests that check how the server finds and verifies an installed Codex used a shell script as the fake `codex` program, which Windows cannot run. They now use a fake process starter instead, so they run the same on every host. The launcher-symlink case no longer compiles a C program. No change to the app.

## 2026-11-18 — Agents start long test runs and builds with t3_command_run

- The instructions agents get now tell them to start every test suite, build, install, push or deploy through `t3_command_run` unless it ends within seconds, instead of running it in their own shell. A run started in an agent's shell was lost when CodeShip restarted for an update, and the chat never heard its result.

## 2026-11-18 — The SQLite reader-fallback test passes on Windows

- The test that checks the server falls back to the writer when its database reader cannot open the file deleted the live database to force that, which Windows refuses while the file is open. It now makes the reader worker report the failure instead, so it runs the same on every host. No change to the app.

## 2026-11-18 — Symlink tests run on Windows without file-symlink privilege

- Tests that link a directory now use a junction, which Windows creates without privilege, through one shared `linkDirectory` fixture. Tests that need a real file symlink skip when the host cannot create one, as the other symlink tests already do.

## 2026-11-18 — The eval for setting a Claude account's Auto-compact after has run

- The `account-auto-compact-window` eval case failed on the tool text from before agents could set a provider account's shared settings and passes on the current text, on GPT-6 Luna and GPT-6 Astra. The results are in the MCP tool use eval's README.

## 2026-11-18 — A worktree fetch that times out starts from the last fetched base

- When a new worktree's fetch of its base branch got no answer in time (a sleeping or overloaded machine), the run failed in workspace preparation. If an earlier fetch left that branch's remote-tracking ref, the worktree now starts from it, possibly a little behind, and the server log records that. Without such a ref the timeout still fails and preparation retries it as before.

## 2026-11-16 — On Windows, an agent session also stops what its CLI left running

- On Windows, a Codex, Claude, OpenCode, Muse or ACP agent session (such as Antigravity) that ended left running what its CLI had started, such as MCP servers and the commands of a turn, once the CLI itself had exited, because Windows ends only the process it is told to. A session now also stops those processes when it ends, as Pi and Grok sessions already did, and closing a Claude or Muse session or quitting CodeShip waits for that stop to finish. Muse model and usage checks, which run no tools, stop what they left running only when they fail or keep their output open, so they stay as fast as before. A Muse host started through `muse.cmd` also no longer leaves Muse running after CodeShip closes it.
- The rest of the server's commands, such as provider version checks and maintenance probes, now stop what they left running when CodeShip kills or cancels them, or when their output is still held open as they end. A command that exits on its own and closes its output starts no extra PowerShell, so checks stay as fast as before.

## 2026-11-16 — A fork finds its project on another machine, and agents and mobile set the update interval

- A delegated task sent to another machine without a project, and a scheduled task shared with other machines, now find the project there by any remote either side knows, the fork's own `origin` first. A fork whose copy on the other machine has no `upstream` remote failed to find it before. A new shared task in a fork is keyed by the fork's own `origin`. Shared tasks this machine stored under a fork's upstream move to that key once, at the next start, and keep their machine order; a task another machine shared keeps its key when you edit it here, so it still finds its project there.
- Agents can read and set **Time between automatic updates** with `t3_environment_read` and `t3_environment_preferences_update` (`minHoursBetweenAutomaticUpdates`), and the mobile app shows it under Settings → Maintenance & about → Updates.
- A fixed-time scheduled task whose time passes while an automatic update waits for running chats to finish runs once right after the update, even when the wait outlasts the missed-run grace and **Catch up a missed run** is off, unless its next run is nearer. That still holds when a restart cuts its run condition, when it waits for another machine's turn and is reached late, or when this machine was still watching another machine's run of the time before. It was recorded as missed before.

## 2026-11-16 — On Windows, stopping a process also stops what it left running

- On Windows, a process that had started another and then exited left that child running when CodeShip stopped it, because `taskkill` finds a process's children only while the process runs. CodeShip now finds them from the parent process id and start time Windows records for each process, also after the parent exited. This covers the commands the server runs (git included), Pi and ACP agent sessions such as Grok, and the Antigravity installation check. The server does this for a command it kills or cancels, or one whose output is still held open when it ends; a command that exits on its own and closes its output skips it, since each stop starts PowerShell. A tree CodeShip cannot end is logged as an error in the server log.
- On macOS and Linux, a command whose own process had exited is stopped through its process group, and that group's number could by then belong to unrelated processes once the command's process id had been reused. CodeShip now leaves such a group alone: a process id is reused only after a group of that number has ended.
- Maintainers: `check:changed` on Windows also stops what its git and `vp` runs leave behind. The lint rule `t3code/no-raw-taskkill` refuses a `taskkill` call and points to the shared tree stop in `@t3tools/shared/windowsProcessTree`.

## 2026-11-16 — Scheduled tasks count every run and skip for 90 days

- `list_scheduled_tasks` now returns each task's runs on that machine over the last 7 and 30 days, by outcome and by skip reason, so the share of runs a run condition skipped can be measured. Run history keeps only the newest 10 skips of each kind, so on a task that runs every 30 minutes it covered a few hours. The counts are kept per task and day for 90 days, start from the runs history still holds, and are removed with the task.

## 2026-11-16 — A scheduled task shows a run condition that keeps failing

- A run condition that prints indented JSON, such as PowerShell's `ConvertTo-Json` output, now has its `reason` (or `error`) field recorded as the check's reason. Only the last line, often a lone `}`, was recorded before.
- When a task's last 3 scheduled checks on a machine all fail, its row in Settings, on linked machines and on mobile, and the thread's Automations panel, show a warning with the latest reason. Each of those runs started anyway, so nothing showed the check was broken. `list_scheduled_tasks` reports it as `failingCheck`.

## 2026-11-16 — Desktop app logs no longer carry e-mail addresses or credentials

- The desktop app's own log lines on screen now replace e-mail addresses with `[email]` and credentials with `[redacted]`, as the server's do. A value logged after its name, such as `"token:"` followed by the token, is now hidden on screen and in OTLP log exports too.

## 2026-11-16 — An agent's POSIX command runs unchanged on Windows

- `t3_command_run` takes `shell: "bash"`, which runs the command as written in bash on every OS. On Windows that is Git Bash, started with the command in a file, so PowerShell 5.1 no longer strips the double quotes from a command such as `grep -E "^# (pass|fail)" results.txt`, which then lost its file argument and waited on its input until the time limit. Without the option a Windows command still runs in PowerShell.
- A Windows command now reads its input from `NUL`, as a command elsewhere reads `/dev/null`, so one that reads input ends at once instead of waiting until its time limit.

## 2026-11-16 — Server logs and traces no longer carry e-mail addresses or credentials

- Server logs (on screen, in the relay log and exported over OTLP), provider event logs, the trace file and exported traces and metrics now replace e-mail addresses with `[email]` and credentials with `[redacted]`: auth headers, API tokens, private keys, sign-in details in URLs and connection tickets. A provider error that named the signed-in account could reach them before. Provider errors shown in a thread now leave out e-mail addresses too.

## 2026-11-16 — Automatic settlement opens pull requests only for threads you wrote in

- Automatic settlement used to open a pull request for any thread with unmerged worktree work, including a subagent's or a scheduled run's, so work that agents had not finished or that had failed review went up for merge. Now only a thread you wrote in from the app gets one; messages T3.CodeShip sends for you, such as the automatic "continue" after a stop, do not count. A thread you never wrote in, such as a scheduled run or a subagent, stays active with its work in view instead; once you write in it from the app, it can get one too.

## 2026-11-16 — `bash` in a Windows agent command runs Git Bash, not WSL

- On Windows, a `bash` or `sh` in a command an agent runs with `t3_command_run` now starts Git Bash, which reads `C:/` paths and finds node, instead of WSL's bash, which can do neither. CodeShip finds Git Bash through the `git` on the command's PATH or in the standard install folders, and leaves that PATH as it is, so `git` in the command is still the one it names. Without Git Bash, `bash` fails with an error that says where CodeShip looked; WSL's bash stays reachable through `wsl`. A program the command starts that runs `bash` itself can still get WSL's, so give it Git Bash's full path.

## 2026-11-16 — A lost agent command keeps a record of how it ended

- When CodeShip's check of a running command's process fails for a reason other than "no such process", it checks again on its next pass instead of reporting the command lost and stopping what the command started.
- A command reported lost (`t3_command_run`'s "Ended without an exit status") now keeps on its record why: its process ended without one, the machine restarted, or its process id now names a later process. The record also keeps when the command was last seen running, what the failed check reported, and its last output. When more than half the commands that ran in the minute up to a loss are lost (a lone lost command counts when it was the only one), CodeShip logs one warning and writes the lost commands to `logs/command-losses.ndjson` in its data folder. A command lost within a minute of the one before it joins the same entry. Both hold across a restart of CodeShip, however long it was stopped. An entry lasts as long as its commands' records, 14 days after each command's end reached its chat, and one CodeShip could not write is written once it can.
- On Windows, stopping a command no longer stops a process that an earlier holder of one of the command's process ids started.
- On Windows, a Ctrl+C, Ctrl+Break or close event in a command's console no longer ends the process that records its exit status, so the command is no longer reported lost: that process now has a console of its own, and the command's console has no window to close.

## 2026-11-16 — The server stays responsive while it looks up pull requests on Windows

- On Windows, every git process the server started froze it for about 130 ms, and the pull request lookups of a sweep started about 14 per thread. With many threads the server stalled for minutes: git commands timed out at 30 s, and Machine health runs and scheduled runs failed to register MCP or prepare their worktrees. The lookups now read a repository's configuration and refs once, with two git processes shared by all of its threads and worktrees, instead of per thread.
- `check:changed` no longer fails on Windows with `listen EACCES` when a checkout's web browser test port falls inside a block the system reserves; the port now comes from a range below the system's own.
- A pull request refresh still sees a branch pushed a moment ago, and an action that acts on the answer (settling a thread, removing a worktree) still reads git fresh.

## 2026-11-16 — A finished run no longer goes back to waiting and blocks its queue

- When a delegated task or command finished just after its parent's run completed, the parent could go back to waiting and lose its checkpoint, and the next queued message did not start until CodeShip restarted. A task result now changes only the parent's task bookkeeping, and the server refuses any write that would put a finished run back to an earlier state or drop its checkpoint. Checkpoint capture, a provider's final events and shutdown recovery now each read a run and write it while holding the thread, so none of them can write a state another change has already replaced.

## 2026-11-16 — The manual Windows server test run fits its time limit

- Maintainers: the Windows Tests workflow now splits a full `apps/server` run into eight shards, balanced by recorded duration, instead of one job that hit the 45-minute limit. Runs of other packages or of chosen files are unchanged.

## 2026-11-16 — Test lint catches early returns hidden behind a platform helper

- **Maintenance:** the `no-platform-early-return-in-tests` lint rule now also flags `if (yield* runsOnWindows) return;` when the helper wraps a host-platform check, and four tests that returned early on Linux now skip instead of reporting a pass.

## 2026-11-15 — Usage resets redeem by one rule on Claude and Codex

- **Redeem usage resets automatically** in **Settings → Recovery** now claims banked resets for every Claude and Codex account on the machine by one rule, with no model involved. When an account's limit is out, CodeShip waits if the limit's plan reset is at most **Wait at most N hours for a plan reset** away (48 by default) and otherwise redeems the banked reset that clears that limit and expires first: a full reset clears any limit, a weekly or 5-hour one its own, a Fable one only Fable's. A reset that would expire unused is redeemed when a limit it clears runs out for the last time before it expires, whatever the wait, and nothing is redeemed while the account can still be used. Claude's weekly 5-hour reset is left for **Use reset**. A claim is made once per limit and plan reset, on Codex even across machines on the same account; for a Claude account signed in on several machines, turn it on on one of them, since two machines could claim at the same moment. It is decided on a fresh, uncached reading of the account, after any **Use reset** on it finishes and with the settings as they are then, and Claude and Codex use nothing once the login holds another account. **Use reset** now spends only the account it was pressed for on Codex too. A claim that used nothing, because the provider refused it or it failed, is tried again after 15 minutes. After a redemption the account's holds lift and its usage is read again.
- The per-account **Use reset credits automatically** switch became this one setting, which starts off: turn it on if you want it. Agents see the outcome of the account's last claim in `usage`, and `maxWaitHours` and `redeemUsageResets` in `orchestrator_capabilities`.

## 2026-11-15 — Windows test runs no longer fail on POSIX-only command tests or drive-letter paths

- Five server tests still failed on Windows: four ran `printf` in a shell that has none, and one expected a Unix path where Windows adds a drive letter. The POSIX ones now skip and the path test follows the host. The remaining command-runner tests that returned early on Windows also skip, so a run reports them as skipped.

## 2026-11-15 — `check:changed` catches a dependency without a license notice

- Maintainers: `vp run check:changed` now checks the third-party license notices the web and mobile builds generate, so a new dependency without a license file fails there instead of in the release build. `vp run licenses:check` runs the same check on its own.

## 2026-11-15 — A cancelled terminal open no longer leaves its shell running

- When opening a terminal was cancelled just as its shell started, for example because the app disconnected, the shell could keep running with no terminal to reach it. It now always belongs to its terminal, which shows its output and can stop it.

## 2026-11-15 — Claude accounts show their banked resets

- **Usage → Limits** now shows how many banked resets a Claude account has and when the next one expires, and **Use reset** uses the one that expires first. Agents' `usage` lists each reset: its kind (5-hour, weekly, full or Fable), how many are left, when it expires, whether it can be used now or only at a limit, and whether it is paused, plus whether Claude offers the account its weekly 5-hour reset and when that is next available. CodeShip asks Claude's own `/limit-reset` in a hidden terminal, on macOS too, at most every six hours and again when the account reaches a limit, and asking never uses a reset.
- Accounts that share a Claude login take turns: a read waits for a reset in progress, and reads due meanwhile are made once. Resets read before one was used, or for a different account than the one signed in now, are not shown, and **Use reset** uses nothing once the login has switched to another account, even while Claude starts. After **Use reset** on a Claude or Codex account, CodeShip reads usage again even if the request was cancelled, and says so when that read did not confirm the new limits. A Claude terminal stopped while it starts is always closed, on Windows too, and one that does not start within a minute is closed so the login's other reads go on. CodeShip reads only answers Claude has finished drawing. A screen it does not recognize, or a Claude config it cannot read, gives agents' `usage` a reason code instead of a guess.

## 2026-11-15 — The Windows test lane runs on a runner this repository has

- The on-demand Windows tests waited forever for a runner that only upstream's account provides. They now run on GitHub's own Windows runner, so a Windows test run starts and finishes.

## 2026-11-15 — Agent commands on Windows no longer open a terminal window

- On Windows, every command an agent ran with `t3_command_run` (tests, builds, installs) opened a console window titled `C:\WINDOWS\system32\cmd.exe`, which Windows 11 shows in Windows Terminal, and it stayed open until the command ended. These commands now run in a hidden window. Their output still goes to the chat as before.

## 2026-11-15 — A failed usage check no longer counts as a full one

- An account whose usage check failed, and whose meters then came back during a turn, no longer looks as if its usage was fully read at the failed check. Only a successful check can free an account waiting out a limit.
- Maintainers: `vp run check:changed` also runs the test files beside each production file that imports a changed file, so a change to a shared helper runs the tests of the services built on it.

## 2026-11-15 — Webhook tasks can check Standard Webhooks signatures, such as ThreadPage's

- A webhook task's **Require signature** now offers a **Standard Webhooks** scheme next to the HMAC-SHA256 one. Enter the sender's `whsec_` secret; requests with a missing or forged `webhook-signature`, or a `webhook-timestamp` more than 5 minutes from when they arrived, are rejected, and a repeated `webhook-id` runs only once. Agents can choose it with `schedule_task` as `signature: { scheme: "standard-webhooks" }`.

## 2026-11-15 — The weekly upstream sync ends within three hours

- The scheduled "weekly sync from T3 Code" task no longer chases a busy main for hours. It merges upstream into the main it started from and, when main moves before it lands, merges main in at most twice more. When main conflicts with the sync, or the run passes 3 merges or 3 hours, it stops, pushes its branch, and names the conflicting files in its report and follow-up. `node scripts/upstream-sync.ts` keeps those bounds.

## 2026-11-15 — A one-machine task no longer runs twice when its machines run different versions

- A task shared with **One machine** could run on two machines in the same occurrence when one of them ran an older T3.CodeShip, because the two followed different rules for deciding who runs it. Machines now tell each other which rules they follow. When a machine that would run the task is on other rules, this one leaves the occurrence to it and records a skip that names that machine; the task row and **Run history** say to update T3.CodeShip on both machines.

## 2026-11-15 — Agents can read each account's usage

- Agents asking `orchestrator_capabilities` with `usage: true` now get each Claude and Codex account's usage: the plan, the 5-hour, weekly and model weekly meters (such as Fable's) with their resets, paid credits or extra usage, Codex's banked resets, and whether the account may be used now (never while it waits out a limit). With `environmentId` they read a linked machine's accounts. A reading older than 10 minutes is read again, at most once every 10 minutes. Paid credits Codex reports spent are dropped. An account whose usage cannot be read shows a reason code instead. Each account has a key that is the same on every machine and contains no account id or e-mail. Claude's banked resets are not read yet.
- A scheduled task that picks its account automatically now takes, among the accounts with room, the one whose weekly limit resets first, so usage that would reset unused goes first. A task chat whose account still has room stays on it.
- A Codex account waiting out a usage limit is used again as soon as Codex says it may be, for example after a banked reset was used, instead of at the limit's reset time, even while its meter still shows 100%. CodeShip checks a waiting account at most every 10 minutes; one Codex gives no answer for is checked hourly as before. Only a full usage check made after the limit counts, never a meter update sent during a turn. A Codex account that Codex says may not be used is skipped by automatic account choice even while its meters show room.

## 2026-11-15 — `t3_command_run` reports the shell it used

- The result of `t3_command_run` now names the shell that ran the command (`powershell`, `bash`, `zsh` or `sh`), so an agent that wrote bash syntax for a Windows PowerShell command sees why it failed. A test keeps the tool's description and the shell the runner picks in step.

## 2026-11-15 — Signing in to an account you just added no longer fails with "no longer available"

- Adding a provider account (**Settings → Providers → Add**) could stop at the sign-in step with "This provider instance is no longer available.", most often for a Claude account. The account had been saved, but the save answered before the server had loaded it, and the sign-in step asked for it in between. A save that adds, changes or removes an account now answers once the server has loaded it, so the sign-in step opens straight away. A finished sign-in likewise reports success once the server runs the account with its new sign-in, so a chat started right away uses it. An account added before this release can be signed in from its row in **Settings → Providers**.

## 2026-11-15 — A chat no longer keeps a queued message held after an old restart bug

- A message queued behind a run that a restart cut could stay held for days, with the chat showing as finished. With "continue threads after an update" on, the next server start now starts it, and a chat with a held queue is marked `queueHeld` in the thread list and the thread summary.

## 2026-11-15 — Agents on Windows are told that `bash` there is WSL

- `t3_command_run`'s description now says that on Windows `bash` reaches WSL's bash (no node, its own home folder) and gives the Git Bash path, so an agent no longer lands in the wrong environment.

## 2026-11-15 — A manual step is decided only on the machine whose list holds it

- Choosing a solution for a manual step starts its chat only on that step's own machine. When the app is not connected to it, the card says so and offers no choice, and the step stays on the machine's pending list instead of running on another machine.

## 2026-11-15 — Windows and POSIX-only tests now report a skip, not a pass

- 19 tests that returned early on the wrong platform reported a pass without running. They now skip, so a test run shows what ran on each platform, and a lint rule refuses new early returns on the host platform.

## 2026-11-15 — See every machine's CPU, memory and disk on the new Machines page

- New **Machines** page, at the bottom of the sidebar rail and in the command palette, and on mobile at the top of **Settings**. It shows each connected machine's CPU use, core count and load averages, memory, swap, free disk space and uptime, refreshing every 5 seconds while it is open. Values turn amber at 80% and red at 90%, and an offline machine offers to reconnect.
- Hover **Machines** in the rail for CPU, memory and disk on every machine at once.
- A machine on an older version shows only CPU and memory until it is updated.

## 2026-11-15 — Windows test runs no longer fail on POSIX-only command tests

- On Windows, 16 tests of commands run apart from their agent used `sh`, `kill` and process groups and failed or timed out there. They now skip on Windows, where their own tests cover the same stop and lost paths, so a real Windows failure is no longer hidden among them.

## 2026-11-15 — Agents are told which shell their commands run in

- The tool agents use to run a long command apart from the chat now names its shell: bash or zsh on macOS and Linux, Windows PowerShell 5.1 on Windows. It also says PowerShell 5.1 has no `&&` or `||` and how to chain steps there, so a Windows command no longer fails with "not a valid statement separator".

## 2026-11-15 — A scheduled run a restart cut before its prompt no longer leaves an empty chat

- When a restart cut a scheduled run after its chat was made but before the task's prompt reached it, the run was shown as failed but its empty chat stayed in the sidebar. The next startup now deletes that chat and shows the run as interrupted in its history; a recurring task runs again at its next time, as after any missed run. A chat you wrote in or moved to another folder is kept.
- A restart-cut run whose chat had only your own message in it was counted as succeeded. Startup now checks for the task's own prompt, so such a run is shown as interrupted.

## 2026-11-15 — Workspace preparation errors say why Git detection failed

- When a workspace could not be prepared because CodeShip could not tell whether a folder is a Git repository, the error only said "Failed to resolve the VCS driver". It now adds the cause: a timeout (and how long), or Git's exit code and its last error lines, such as a broken `.git/config`. A folder that is simply not a repository is still treated as one.

## 2026-11-15 — Pull request lookups start far fewer git commands

- A pull request lookup used to start about ten `git` commands, each re-reading the repository's remotes and configuration. On a machine short of memory with many open chats this added up to hundreds of commands and slowed the server. A lookup now reads the remotes and each configuration value once and shares them for the whole lookup.

## 2026-11-15 — Automatic updates no longer cut running scheduled runs

- A machine that always has a chat answering used to install an update after a fixed 2-hour wait, which cut every running turn and its delegated chats. Now, after the wait, the update holds new scheduled starts so the running turns can finish, installs when they end, and starts the held runs right after. A turn still running after a further 3 hours is cut and resumes as before, and the log names each chat it cut.
- New setting **Time between automatic updates** (**Settings → Maintenance**, default 4 hours): after a restart, automatic updates wait this long before installing the next release, so a machine that receives many releases a day restarts a few times instead of at every release. The setting is shared like the other update settings; agents do not set it yet.

## 2026-11-15 — `check:changed` installs the browser its web browser tests run in

- For contributors: on a machine without Playwright's Chromium for the current Playwright version, `vp run check:changed` failed every web browser test with "Executable doesn't exist". When a run includes web browser tests, it now first installs the Chromium build CI installs. Already installed, this takes about two seconds.

## 2026-11-15 — Pull request guides are written in your app's language

- A pull request's review guide is now written in the app's language (**Settings → General → Language**) on web, desktop and mobile. Its closing "Other files" stop is labelled in that language too. Before, it came in English whatever language you chose.
- Each language keeps its own guide. Guides written before this release stay as the English ones; in another language, choose **Write guide** to have one written in it.
- Agents writing guides with `write_pull_request_guides` and reading them with `read_pull_request_guide` can pass `language`, such as `uk`; without it they write and read the English guide. Apps that predate this release keep getting English guides.

## 2026-11-15 — Manual steps show in your app's language

- A manual step's AI review is now written in the app's language (**Settings → General → Language**). Before, it followed the language of the step's title, which agents write in English, so the review came in English whatever language you chose.
- Once its review is ready, a step's text and title show translated into the app's language too, in the thread list, the sidebar and the **Manual steps** page, on web, desktop and mobile. The chat that **Choose** starts still gets the step as it was written.
- Reviews written before this release are dropped and written again in your language the next time a step is shown. Apps that predate this release keep getting English reviews, and a server that predates it shows steps as written.

## 2026-11-15 — A restart no longer leaves a chat's next message waiting forever

- When a server restart cut a chat whose agent had already finished its turn, a message queued behind it stayed held for a resume that never came, so the chat never ran again. A message queued behind a run whose turn had finished now starts after the restart. A chat a restart already left in that state starts again on the next start. A chat that is snoozed, settled or archived still stays as it was.

## 2026-11-15 — A long database update no longer floods the server's trace files

- While a large database was updated at startup, the server wrote a trace entry for every stored row it rewrote, about 10 MB every 10 seconds, so the trace files lost everything from before the update within minutes. The update now writes one entry per step instead.

## 2026-11-15 — Tests check that `t3 doctor` removes old tool output before it compacts

- Maintenance only, with no change in behavior. A test now runs `t3 doctor`'s compaction on a database file and checks that it removes tool output older than the **Remove old tool output** setting allows, keeps newer output, and returns the removed space to disk.

## 2026-11-15 — Service updates no longer pile up launchers

- When T3.CodeShip runs as a service, each update handed the service to the new release's launcher but kept the previous launcher running, so every update left about 300 MB behind until the service restarted. A launcher that took over the service now hands it back to the one the service manager started, which starts the newest launcher, so a service runs at most two launchers. A service installed with an earlier release runs at most three until `t3 update` or `t3 service install` on that machine reinstalls it, and launchers that piled up before this release stay until the service restarts.
- If a new launcher fails after it took over, the service now restarts, so nothing that launcher started keeps running beside the next server. A service installed with this release or later then keeps its old launcher until the next release. Before, the old launcher took the service back on its own, could start the release it had handed over instead of the one the service had moved to, and could do so while the failed launcher's server was still running.
- Stopping the service while an update hands it to a new launcher now stops it at once, instead of starting the new launcher and waiting until the service manager forced the service down.

## 2026-11-15 — Skills page works for Codex accounts connected with ChatGPT

- On the Skills page you can now copy a skill to a Codex account connected with ChatGPT and turn its skills on or off, as you already could for a Codex account that uses an existing login.

## 2026-11-15 — Windows Codex accounts keep configuration changes

- Skill toggles and other Codex configuration changes made through an added account on Windows now survive provider refresh and reach the shared Codex home, including configurations linked to a dotfiles folder. Conflicting, unrecognized or oversized copies are kept as backups instead of being replaced.

## 2026-11-15 — Git commands that finished are no longer reported as timed out, and idle chats stop starting git

- When the server stalled, for example while agents loaded the computer, a git command or other command that had already finished could be reported as timed out, and the action that ran it failed. A command that finished before its time limit now counts as finished, and starting it no longer eats into its limit.
- Starting git no longer freezes the server. On a loaded Windows computer, starting each git process took seconds, and the server answered nothing meanwhile. Git and the server's other commands now start on a separate thread. A command cancelled while it waits to start stops at once, and if that thread fails, the commands it started end with the processes they left running.
- Idle chats no longer start git every minute. Branch and pull request checks reuse each worktree's git state for up to five minutes and read it again before acting on the answer, and a worktree whose unmerged work keeps its chat open is checked once per hold instead of every minute, even when several chats share it.
- **Settings → Source control → Git fetch interval** has a minimum of 15 seconds, the shortest time between fetches of a repository. A shorter value is raised to 15 seconds, and 0 still turns it off.

## 2026-11-15 — Agents can name a chat by the link T3.CodeShip gave them

- Every agent tool that takes a chat's thread id now also takes the chat's `link`, the `<t3-thread://v2/…>` form T3.CodeShip's tools return, with or without its angle brackets, as a Markdown link, or as the web address an outside client gets. A link to a chat on a linked machine goes to that machine, as `environmentId` would. Before, `t3_thread_read` answered such a link with "Thread … is no longer available" even for a running chat, so a machine inbox run could take the chat for stopped, clear its claim and start a second chat on the same work.
- A link the tool cannot follow now says so: one that names no chat, one for another machine passed to a tool that works only here, or one whose machine differs from the `environmentId` passed beside it. A link to a machine that is not linked names that machine. A chat that really cannot be found is reported as not found, without saying it was ever there.

## 2026-11-15 — The server stops rereading idle chats while it checks for an update

- With many Codex chats, the server reread every chat that had ever used Codex's shared session each time any chat's work changed, once for every open window and linked computer, to tell whether an update would stop anything. That kept the server and the disk busy and filled its trace log in seconds. It now reads only the chats with work a restart would stop, once for everyone who watches.

## 2026-11-15 — Claude chats try registering their MCP tools again

- When a Claude chat's MCP tools took longer than 90 seconds to register, its turn failed with "Claude timed out while registering its MCP tools". Registration is now tried once more before the turn fails, also in a new chat such as a scheduled task's, as long as Claude saved no conversation file on the first try.
- A stall of the server counts against that limit, and the other limits that already skip time the computer slept, for at most a second: a stall shorter than five seconds used to cost up to five.

## 2026-11-15 — The server keeps up while agents load the computer

- Agents, and the commands they run with `t3_command_run` or in a terminal, now run at a lower CPU priority than T3.CodeShip's server on Windows, macOS and Linux, so builds and tests that use every core no longer leave the server too slow to answer its chats or register a Claude chat's MCP tools.
- The background checks that look for chats to recover after a usage limit or a lost connection, pull requests to sync and runs to settle, along with storage cleanup and maintenance, now read the database on readers of their own, so a slow check no longer delays opening a chat or starting a turn.
- When a provider's start or a Claude chat's MCP tools time out because the server itself stalled, the error now says so and names the log of the server's stalls, and the same message runs again by itself, as it does when the computer slept.

## 2026-11-15 — The fork's shared tasks say which machines get no copy

- `machine-config.json` now says that the translation and upstream sync tasks exclude Zoro-PC in their settings and that the job machine gets no copy, because it is not linked to the machines that run them. Before, it said both were excluded in the task settings, which CodeShip refuses for a machine no copy can reach.

## 2026-11-15 — The fork's translation and upstream sync tasks are shared

- The fork's daily translation check and weekly sync from T3 Code read their instructions from `automations/` in this repository and run as shared one-machine scheduled tasks: Zoro-VPS first, the MacBook when the server is down. `machine-config.json` declares both tasks, so `machine-config.mjs check` on either machine reports a copy whose prompt, schedule, model or machines differ.

## 2026-11-15 — Claude Full access follows the settings Claude Code keeps

- Whether a Claude chat may use Full access now follows only the settings Claude Code itself keeps for the chat. Before, T3.CodeShip read your organization's cached settings, the `--settings` launch argument and, for a provider account with its own config folder, that folder's `settings.json` by itself, so a setting Claude Code ignores could still turn Full access off: one in a file with an invalid field, comments or trailing commas, a bypass switch value Claude Code does not accept, or an account `settings.json` Claude Code cannot read.
- Full access, tool search and a delegated chat's prompt cache lifetime now share one settings read when a Claude process opens. It is taken before a running process is replaced, so when a model change needs a new process whose settings cannot be read, such as a `--project-config-root` folder that no longer exists, the turn says why and the running chat keeps working.
- When the `--settings` launch argument has a field Claude Code rejects, a Claude chat still gets its thinking, fast mode and compact window choices and the tool search switch. Before, these went inside the rejected settings, so Claude Code dropped them too, or the tool search switch made the rejected settings valid again with their restrictions.

## 2026-11-15 — Delegated chats on another machine settle even when that machine is busy

- A task delegated to a linked machine settles its chat there once its parent has the result, but when that machine was too busy to answer or the connection dropped at that moment, the chat stayed active until it settled by itself after three quiet days. The settle is now tried again for about 20 minutes, and only while that chat still has nothing newer to show, such as a message sent to it since. Stopping the parent or cancelling the task ends those tries at once, so the stop reaches that machine without waiting and the chat there stays as the stop left it.

## 2026-11-15 — A scheduled run cut by a restart keeps its chat

- When a restart cut a scheduled task's run right after its chat started, **Run history** marked the run as failed and lost its chat. The chat went on working after the restart, but it did not count toward the task's **Live runs** limit, so the next time could start a second chat beside it, and the task's group did not file it. A run now records its chat before starting it, and after a restart a run whose chat got its prompt counts as started: it opens its chat, counts toward the limit and is filed with the task. A run whose chat never got its prompt still fails as interrupted. This holds whether T3.CodeShip was quit or crashed, and a **Run now** run goes on when the client that started it disconnects.
- The agent tool evals now check that an agent asked to let an interval task run two chats at once raises `maxLiveRuns` on that task instead of creating a second task.

## 2026-11-15 — Claude's skills and update channel follow every managed setting

- The Claude skills T3.CodeShip lists, the release channel it checks for Claude updates, the endpoint behind a Claude provider's status and the label Claude sessions report now come from your organization's managed settings wherever Claude Code finds them: `managed-settings.d` drop-ins, MDM and the account's server-managed settings. On Windows they are read from `C:\Program Files\ClaudeCode`, where Claude Code keeps them. A provider's `--setting-sources` and `--project-config-root` launch arguments now also apply to the settings read for its skills, and, as in Claude Code, a settings file with one invalid field counts for nothing there too. A delegated Claude chat's prompt cache lifetime also comes from the account's server-managed settings and the `--settings` launch argument.
- When your organization computes Claude's settings with a policy helper for your operating system, which T3.CodeShip cannot run, or Claude's cached copy of your organization's settings cannot be read, T3.CodeShip no longer guesses: Full access is unavailable, no Claude skills are listed, the update check is skipped, a delegated chat keeps Claude's own cache lifetime, `t3_command_run` tells the agent why it cannot run, and a provider without a login of its own shows a warning that its login cannot be confirmed instead of showing as signed out. A policy helper set only for another operating system no longer counts.
- A Claude message that names no skill no longer waits for Claude's skills and settings to be read before it is sent.

## 2026-11-15 — Releases publish again after notes landed out of date order

- A shipment whose release-notes entry landed above newer ones stopped every later release, since each release checks its notes against the one before. The entry is back in date order, the check now lets a shipment move an earlier entry back into place, and pushing to `main` from a T3.CodeShip checkout runs the same check first.

## 2026-11-15 — `t3_command_run` commands get the agent's shell environment

- A command an agent ran with `t3_command_run` got T3.CodeShip's own environment, so the variables the agent's own shell commands get were missing, such as a `NODE_OPTIONS` set in Claude's `settings.json` `env` or in Codex's `[shell_environment_policy.set]`. The command now gets them too, read for the chat's folder the way the agent's session reads them, along with the variables set on the provider account in **Providers**. A Codex `shell_environment_policy` applies whole, so `inherit`, `exclude`, `include_only`, `filters` and the default excludes also remove variables, as in Codex's own shell, Codex's own launch variables such as `NODE_REPL_AUTH_TOKEN` stay out even when the policy sets them, and Codex's `apply_patch_preserve_line_endings` feature reaches the command, so running Codex's `apply_patch` there keeps a file's line endings exactly when Codex would. A Muse Code command keeps out an inherited `META_API_KEY`, as Muse itself does, unless the provider sets its own. On Windows it also starts from T3.CodeShip's environment, as the agent's own shell commands do, instead of the variables Windows keeps for your account; values outside your system code page, such as a Cyrillic folder name, arrive intact, settings that change `PATH` or `SystemRoot` cannot change which PowerShell runs it, and a command still reports its real exit code when the agent's environment sets `ERRORLEVEL`. On macOS and Linux a shell option the agent's environment sets, such as `SHELLOPTS=errexit`, applies to the command without stopping T3.CodeShip from recording its exit code. When they cannot be read, for example because the agent's provider was turned off or removed or Codex does not start, Claude's `--settings` launch argument names a missing file, or your organization computes Claude's settings with a policy helper, the agent is told why and nothing runs.
- A Claude provider's `--setting-sources` launch argument now also limits the settings files T3.CodeShip reads for its chats, such as whether Full access is allowed. `ENABLE_TOOL_SEARCH` now also comes from your organization's managed settings wherever Claude Code finds them, including MDM and the account's server-managed settings. As in Claude Code, a repository root's `.claude/settings.local.json` counts only when you own that folder, its `.git` and its `.claude`; otherwise the one in the chat's folder does. A settings file or `--settings` value with one invalid field counts for nothing; `--settings` is judged as Claude Code receives it, so a `false` bypass switch T3.CodeShip leaves out, or a field T3.CodeShip sets for the turn's model options, does not count against it. `--project-config-root` moves the project and local settings to the folder it names, at its real path as Claude Code reads it; a turn whose `--project-config-root` is not the absolute path of an existing folder you can list now stops before Claude starts and says so.

## 2026-11-15 — Claude chats no longer stay working after a background task reports back

- When a Claude subagent or background command finished while the agent was still working, and you sent a message right then, Claude answered both in one go. T3.CodeShip still waited for a separate answer to the task's report, so the chat showed as working for hours and every message sent after that waited in the queue. That wait now ends as soon as Claude has answered, and it also ends when Claude is not working on the report two minutes later.
- When Claude's session closed while a message was being sent, the run could show as running with nothing sent to Claude. A message sent while the session restarts now goes to a new session, and a session that closes once the message is on its way ends the run instead of leaving it running.

## 2026-11-14 — Stopping a command on Windows also stops what it left running

- On Windows, stopping a command (cancelling its task, stopping the chat, a timeout) ended it only while its wrapper was still running. When the wrapper had ended, or a restart cut the stop, what the command had started kept running although the task was reported stopped or lost. A stop now also ends every process that descends from the wrapper's pid and started after the command did, including after a restart.

## 2026-11-14 — Auto no longer starts on a signed-out account when every account is limited

- With account switching on, Auto already took the first account with usage left, but when none had any it started a new chat on the first account in the order, even one whose login had failed, and kept a chat on a signed-out account. It now waits on a signed-in account instead: a chat stays on its own account while that account can still run, and otherwise starts on the signed-in account whose limit ends first. See [Auto](user/thread-sidebar.md).
- A chat whose login was rejected before the agent did any work moves to another account as soon as one gets usage back, instead of up to ten minutes later. It moves when its message had attachments too, and sends them again with the message instead of waiting for you.
- When a limited or signed-out Auto chat looks for another account, or for room on its own, it checks usage for the model Auto runs now, not the one the chat last ran, so changing a coordinator model no longer keeps it waiting on a limit that model does not have, and a banked usage reset is spent only when that model is used up.
- A Claude turn that the API refused with 401 now counts as a rejected login even when Claude sends no sign-in error first: the chat shows how to sign in again instead of ending as completed, the account reads as signed out, and the chat moves to another account.

## 2026-11-14 — Link errors say what answered at each address

- When linking an environment, or reaching a linked one, fails because nothing answers there as T3.CodeShip, the error now says what happened at each address: it did not answer in time, could not be reached, answered with an HTTP error status, answered as another environment, or sent an answer that is not a T3.CodeShip environment's. Before, it only listed the addresses.
- Test servers now listen on 127.0.0.1, the address their tests dial, so another program that opens the same port on 127.0.0.1 can no longer answer for them. This made the linked-environment tests fail now and then on a busy machine. A lint rule now reports a test server that listens on a port without naming its address.

## 2026-11-14 — Runs move off a Muse Code account whose login was rejected

- When Muse Code refuses a message because it rejected the account's login, the run now fails with "Muse Code rejected this account's login. Run `muse login` on this T3.CodeShip server host." and the account shows as signed out in **Providers** and **Manual steps**. Before, the run failed with Muse's own error, and Auto, account switching and scheduled tasks kept sending work to the account. While it is signed out they use the next Muse account, and with account switching on, a chat that failed this way before its agent did any work starts again there with the same message, as for Codex and Claude. The account counts as signed in again once you run `muse login` on the host and refresh provider status, or once a message sent after the new login completes; a chat still running on the old login does not clear it. A new `muse login` takes effect without restarting T3.CodeShip. When the provider instance sets its own `META_API_KEY`, the message says to replace that key instead, because the key outranks `muse login`. An MCP server that refuses its own credentials does not sign the account out.
- A chat on a Claude account whose login was rejected now moves to the next Claude account too. Claude's "Failed to authenticate" notice counted as a reply, so the chat never moved. The notice no longer shows as a message; the error below it already says how to sign in.

## 2026-11-14 — One-machine tasks no longer run twice across versions

- A one-machine scheduled task could run twice in the same slot when its machines ran different T3.CodeShip versions: the later machine could not read the first machine's answer, counted it as away, and started the run while the first machine was still running it. The check now reads only what it needs from the other machine's answer, so a newer version that changes anything else no longer hides its run.
- A machine ahead in the order that answers in a way this version still cannot read now counts as running the time: the later machine waits and checks again, as it does for a machine that is still running, and leaves that time to it when the next one is due. A machine that cannot be reached at all is still taken over from, as before.
- While watching another machine's run, a later machine now asks every machine in the order each time, so a run another one started meanwhile is no longer missed.
- When a linked machine's answer cannot be read, **Settings → Machines & access → Linked environments**, `t3 environment list` and the task's warnings now say which machine runs the older version and to update it, instead of asking you to update both, whenever the two versions compare. The warning has a line of its own and stays while that version runs there, also after a call that works or while that machine does not answer.

## 2026-11-14 — Local tools can read the folder each Claude account runs in

- T3.CodeShip now writes `providers/claudeAgent/accounts.json` in its state folder (`~/.t3/userdata` by default), listing each enabled Claude provider with the folder it runs Claude in, so a tool that reads Claude's login, such as a usage meter, no longer has to work the folder out from the settings and get it wrong. A folder set from a secret is listed without its path, and a provider that cannot start is listed with its reason. See [Separate accounts or configurations](user/providers-claude.md#separate-accounts-or-configurations).
- On Windows, provider **Environment variables** named in lower or mixed case now count as Windows reads them. A Claude provider's `claude_config_dir` runs it in that folder; it used to sign in to a folder T3.CodeShip made for it instead. A `claude_code_entrypoint` replaces T3.CodeShip's label, and a Codex account's `codex_home` that moves it to another login clears its usage-limit holds, as `CODEX_HOME` does.
- A Claude provider whose `CLAUDE_CONFIG_DIR` is a relative path now uses the same folder in every chat, resolved against the folder T3.CodeShip started in; each project used to get a folder of its own. Sign in to such a provider again, or set an absolute path.

## 2026-11-14 — Runs move off a Codex account whose login was rejected

- When Codex rejects an account's login (its saved sign-in no longer works, ChatGPT refuses a ChatGPT-sharing connection's token even after renewing it, the connection was removed, or it no longer allows token sharing), the run now fails with "This account's sign-in was rejected" and the account shows as signed out in **Providers** and **Manual steps**. Before, the run failed with Codex's own error, the account showed only a failed status check, and Auto, **Switch accounts at usage limits** and scheduled tasks kept sending work to it.
- While the account is signed out, they use the next Codex account that can run the model, and a chat that failed on it before its agent did any work starts again on that account with the same message, as for a Claude account. It counts as signed in again once you sign in (`codex login`, or reconnect ChatGPT in **Settings → Providers & models**).
- A ChatGPT-sharing connection refused that way keeps its saved sign-in, so it runs again by itself once ChatGPT accepts one of its tokens. Until then it stays signed out, also after T3.CodeShip restarts or when a later check fails for another reason, such as a network error. A new sign-in on that connection is not affected by the old refusal. An error that only mentions a 401 from something else, such as a required MCP server refusing its own credentials, does not sign the account out.

## 2026-11-14 — Commands agents wait on keep running through updates

- An agent that ran tests, a build or a push in its own shell and waited for it lost the result when T3.CodeShip restarted for an update, so updates sat on "waiting for background work". Agents now run such commands with `t3_command_run`. T3.CodeShip runs the command itself, outside the agent and the server, and keeps its log and exit status on disk. After a restart it picks the command up again, and it wakes the chat once when the command ends. Because the command runs without an approval prompt, `t3_command_run` works only in chats set to Full access and the default mode; elsewhere the agent runs the command in its own shell.
- On web and mobile, the chat's Working line and background-work list show each of these commands with its elapsed time, and stopping the chat ends them and everything they started, even when T3.CodeShip restarts while stopping them. Updates no longer wait for them. The Safe update dialog, Update everything and the update button's tooltip say which commands carry on through the update.
- `t3_background_wait` is removed. A chat that was waiting through it when this update installs gets its note with your next message.

## 2026-11-14 — An update that rewrites the database shows its progress instead of failing to start

- The update that shortens stored event ids rewrites every event, which takes minutes on a large database. The desktop app gave up on the backend after 3 minutes, reported that it could not start and restarted it, and each restart began the rewrite again. The rewrite now saves its progress as it goes and continues where it stopped after a restart or a quit, and the desktop app shows **Updating T3.CodeShip** with how much is done until it finishes. Scheduled tasks wait for it.
- A background service that updates itself now rolls an update back only when its migration stops making progress for 30 minutes, not after 30 minutes in total. This starts with the update after this one, because the version already running decides the deadline. The app that started the update waits as long, instead of reporting it failed after 32 minutes.
- When a migration stops making progress for 3 minutes, the desktop app reports that the server did not become ready and offers its recovery options, instead of showing the same progress forever.

## 2026-11-14 — Tool-use evals name the Codex login they run on

- The MCP tool-use evals ran on whichever Codex login `CODEX_HOME` held (by default `~/.codex`), which can be a different account from the one CodeShip runs Codex on, and nothing said which. An exhausted login then failed every sample after about four minutes of retries. The run summary now names the login, a login that is out of usage stops the run at once with its reset time, and the eval's README says how to run on a CodeShip account's login.
- The evals' own tests pass again after the Auto coordinator brief was reworded. They no longer copy the brief's wording, which its own tests cover.

## 2026-11-14 — Automated work waits while the machine is short of memory

- Scheduled runs, delegated tasks and the emulators agents open started no matter how little memory was left, and on a 24 GB Mac they filled it until the kernel panicked. They now wait while the machine that would run them is short of memory: a scheduled run is skipped and **Run history** names the reading (a **Once** task tries again 5 minutes later), a delegated task is refused so the agent works in its own chat, and an agent's emulator or simulator stays off. On macOS, memory is short once compressed memory takes 35% of it or macOS reports memory pressure; on Linux and Windows, once less than 2 GiB is available. Chats you start, **Run now** and webhook runs always start. Turn it off or change the limits in **Settings → Maintenance & about → Background activity**.

## 2026-11-14 — A scheduled-task check can change a ThreadPage thread's description and status

- A run condition can now set a thread's description, status or both with `PATCH $T3CODE_THREADPAGE_URL/threads/<thread id>`, through the machine's saved ThreadPage token, so a check can write a heartbeat itself instead of starting a chat for it. The change names the `revision` the check read, which the folder list now shows for each thread: CodeShip reads the thread right before changing it, and when it has changed since, the check gets 409 `stale_revision` with the thread as it is now instead of overwriting it. It needs **Can edit and organize** access and answers ThreadPage's refusals the same way as listing threads and adding notes. See [Read and write ThreadPage from a check](user/project-settings.md#read-and-write-threadpage-from-a-check).

## 2026-11-14 — New worktrees run the repository's `t3.json` setup action

- A worktree made for a chat that an agent, a scheduled task or an MCP launch starts could open with no `node_modules` and no `.t3/setup-*` marker, because the setup action only ran after someone imported it from `t3.json` in Settings. A project with no action list of its own now runs the setup action its `t3.json` declares. A project that edited its own actions keeps them as saved, including a list with no setup action.

## 2026-11-14 — Agents release a background wait with `clear: true`

- `t3_background_wait` keeps a Claude chat in Working until the tasks it names end. To release that hold early, an agent now passes `clear: true`. The old `waiting` flag read like a field for what the agent was waiting on, so agents filled it with text such as "integration lock" and the call failed. Leaving out `clear` holds the chat in Working, as before.

## 2026-11-14 — A restart no longer leaves a delegated chat uncontinued

- A chat started by another chat (a delegated task) that a server restart cut while its parent was also running could stay idle forever, because the parent's recovery marked the child's provider thread idle first. Recovery now leaves a delegated chat's provider thread to that chat's own recovery, and a test covers the decision that resumes it.

## 2026-11-14 — A chat whose provider is slow to resume is retried instead of left queued

- When a provider did not resume a chat in time, for example on a server starved of CPU, the run failed for good and the next message stayed queued for hours. The wait for a resume now also grows with the host load per CPU (up to 60 minutes), and a start that times out is retried automatically after 0, 1 and 5 minutes, each time with a longer wait, like a start cut by a lost connection. After the last retry the chat stays failed and Chat Doctor picks it up.

## 2026-11-14 — Chat folders

- You can now put chats in folders of your own, such as "Autopilot" or "Optimization". Create one with **New folder…** in the sidebar filter menu or the command palette, and move chats in with **Move to folder** in a chat's right-click menu, its header menu, the command palette, or the mobile chat menu. Folders sit at the top of the sidebar; right-click one to rename, delete or reorder it. Each machine keeps its folders, empty ones and their order included, so your desktop, browser and phone show the same list.
- A folder holds its settled chats too, also ones settled long ago: **Show N more** below a folder loads them, and **Settled** leaves out chats that are in a folder.
- A scheduled task's **Group** is now the folder of its chats: every chat a task starts lands in the folder named after its group, and changing the group moves the chats it already started. Agents can file chats with `t3_thread_organize`, and `t3_thread_list` shows each chat's folder.

## 2026-11-14 — The database stores event ids in a fraction of the space

- Every stored event carried an id of about 320 characters, because it spelled out the chat and provider session it belonged to, and each id is indexed. A new event now gets a short id, and an update rewrites the ids already stored, taking the event id column from 573 MB to 74 MB on a 14 GB database. Run, step and turn ids no longer re-escape the ids they contain, so those ids and the data that repeats them stay shorter too. The space returns to disk gradually as the database reuses it.

## 2026-11-14 — `t3 doctor` also removes old tool output and Settings sees fragmented space

- `t3 doctor` now removes command and tool output from idle chats with the same rule and **Remove old tool output** setting the server uses before it rebuilds the database, so a doctor run no longer keeps output the server would have removed.
- Removing that output leaves pages partly empty, and only `t3 doctor` returns them to disk. The database size shown in Settings → Maintenance & about → Storage & cleanup now estimates that space, measured after each cleanup pass (so it appears within hours of starting the server), and suggests `t3 doctor` when it reaches 1 GiB. `t3 doctor` reports it too.

## 2026-11-14 — Server updates that migrate the database no longer copy it

- An update that changes the database schema copied the whole database file for its rollback, which on a disk without copy-on-write (ext4) took minutes and could stall a busy disk. When the database is in WAL mode, as it always is here, the launcher now holds the database as it was and keeps the new version's changes in the write-ahead log, which a failed update deletes. The rollback needs free space only for what the migrations change. A failed update still restores the database before either version starts. The launcher picks this up after a local `t3 service update`.

## 2026-11-14 — A server update brings the background service its new launcher

- The launcher that runs the background service stayed on the release that installed it, so a launcher fix reached a machine only after someone ran `t3 service install` there. After an update commits, and whenever the service starts, the old launcher now checks that the newer release's launcher loads the service state and then hands the service to it. If that launcher fails the check or exits with an error, the old one keeps running the service. The one-time `t3 service install` is needed only once more, to put a service on a launcher that has this hand-off.

## 2026-11-14 — Large chats get more time to resume

- Resuming a chat gave the provider a fixed 5 minutes, however large the chat or busy the machine, and a retry waited the same 5 minutes, so a big chat on a loaded host failed every time. The wait now grows with the chat (one extra minute per MB of messages) and doubles after each earlier resume timeout, up to 60 minutes. Small chats on idle machines still wait 5 minutes.

## 2026-11-14 — A restart no longer strands a chat waiting on a finished helper

- When the server restarted while a chat had ended its turn to wait for a helper, the helper's result was held for a resume that never came, so the chat stayed queued and never ran again. A restart now holds a message that an agent, the server or a scheduled task queued only when it also resumes a cut run; otherwise it starts at once. Messages you queued are still held for you to resume.

## 2026-11-14 — The database stops growing with old tool output

- Every command and tool result stayed in the database forever, so it grew by about a gigabyte a day on a busy machine, and most of that was output nobody would open again. The server now removes command and tool output from a settled, archived or deleted chat once it and every fork of it have had 7 days without activity. Every step stays in the chat, and expanding one shows "Output is no longer available." A chat keeps its output while it or any fork of it is open, pinned or recently active, and MCP app results always keep theirs. Change or turn this off with **Remove old tool output** in Settings → Maintenance & about → Storage & cleanup; the space returns to disk gradually while the server runs.
- That page also shows how large each machine's database is and how much of it can be reclaimed, and the server logs the size after each cleanup pass.
- A server update that applies no database migration no longer copies the whole database for its rollback, so it needs no free space for a copy and no time to make one. An update that migrates still makes the copy. The launcher picks this up after a local `t3 service update`.

## 2026-11-14 — A scheduled chat no longer waits for hours on an approval nobody sees

- In a scheduled task with Full access, Claude still asks before touching files it protects even under bypass, such as its own settings. Nobody was watching to approve, so the chat waited for hours and the task skipped every time after it. Such a step, in the chat or in a delegated task with Full access it started, is now declined, with a reply from T3.CodeShip telling the agent to finish the rest and say what still needs you. A step in work you started yourself, such as a message you sent into one of those chats, still waits for you.
- A run's chat in which nothing has happened for 2 hours on Claude, or 5 hours on other providers, now counts as stalled, also when it waits on delegated tasks that have all gone that quiet, and no longer counts toward the task's live-run limit. The next scheduled time stops it and its delegated tasks with the reason, and **Run history** marks that chat's run as failed with the same reason. The limits sit above the longest quiet stretch real turns of each provider had while still working. A chat waiting on a task that runs on another machine is never treated as stalled.
- For a shared task set to **One machine**, a stalled chat no longer holds the other machines back: they no longer count it, and the machine it runs on stops it at the next time, even while it waits its turn.

## 2026-11-14 — `check:changed` checks against the dependencies the branch locks

- For contributors: after a rebase or pull onto a commit that added a dependency, `vp run check:changed` ran every step against the older install and failed late, on a module it could not find. It now installs `pnpm-lock.yaml` with `--frozen-lockfile` before any check, as CI does. When nothing changed this takes about a second, and a `package.json` the lockfile does not match fails at once.

## 2026-11-14 — A provider turned off for a project no longer keeps working on its own background work

- A notice from the agent's own background work, such as Claude's background task finishing, is a turn the agent has already started by itself. When its provider was turned off for the project, that notice was refused or waited with your queued messages, and the agent went on acting on it with no turn in the chat, so every T3.CodeShip tool refused it. T3.CodeShip now cancels the notice and closes that provider's session, so no turn runs on a provider the project turned off. A notice from a provider that is still on runs even when a message queued ahead of it waits on a provider turned off. Your own queued messages still wait for you to press **Resume**.

## 2026-11-14 — Scheduled tasks remember who last changed them

- A scheduled task said when and on which machine it last changed, but not who changed it, so a task switched off by surprise left no trace of whether a person or an agent did it. Each change now records whether it came from the app or from an agent, and for an agent the chat or scheduled run that made it, or the name of the outside client. `list_scheduled_tasks` returns this as `changedBy`, and a shared task's copies carry it to your other machines. Tasks last changed before this update show no author.

## 2026-11-14 — Windows and Linux updates no longer wait for the Mac build

- Each release waited until GitHub gave it a macOS machine to build the Mac app, which took up to 9 hours, so Windows and Linux updates waited too. Windows and Linux releases now publish as soon as they are built, and the Mac app is attached to the same release when its build finishes. Until then, Macs keep the version they have and their update check keeps working.

## 2026-11-14 — Auto reviews with both providers' configured primary models

- Auto's coordinator reviews implementation itself and requests an independent review from the other provider, using each provider's Auto model and effort from Settings. It reports an unavailable independent review as incomplete. Implementation can use whichever Claude or Codex model best suits the task.

## 2026-11-13 — Finished delegated chats on another machine settle by themselves

- When an agent handed a task to a linked machine with `delegate_task`, the chat it started there stayed in that machine's active list after the result came back, until it auto-settled days later. Once the result reaches the chat that delegated it, that chat now settles if it completed with no question or queued message waiting. A failed, stopped or waiting one stays active, and a new message there makes it active again.
- Chats an agent opens with `t3_thread_launch` stay as they are: those are chats someone asked for, so they settle when their own agent, you or auto-settlement settles them.

## 2026-11-13 — Scheduled tasks have a live-run limit

- A task that starts a new chat for each run could still pile up runs: a chat reads as finished between turns while the tasks it delegated to other agents still work, so the next scheduled time started another one. A task now has a **Live runs** limit, 1 unless you raise it in its editor (up to 10), and a scheduled time is skipped while that many of its runs are working. A run counts as working while its chat runs or waits, or while a task its chat delegated still runs. **Run history** says so ("Its live-run limit was reached: earlier runs were still working.").
- A shared task set to **One machine** counts its working runs on all of its machines, and **Run history** names the machine whose runs filled the limit.
- Agents set the limit with `schedule_task` (`maxLiveRuns`), and `list_scheduled_tasks` shows each task's limit and how many of its runs are working.
- Existing tasks keep the limit of 1. **Once** tasks, **Run now**, webhook runs and tasks that post into one thread are unchanged.

## 2026-11-13 — Browser tabs agents use keep drawing in chats nobody has open

- On Windows and Linux, a browser tab an agent drove in a chat you were not looking at, such as one a scheduled task started, drew no frames. Pages that wait for the next frame never got one: ChatGPT's message box never appeared, and the agent's clicks and typing waited until they timed out. The desktop app now keeps such a tab drawing while the agent uses it and through the rest of its turn, also while the window is minimized or hidden, and lets it rest again once the agent is done.

## 2026-11-13 — Agents can send a held queued message first

- **Send now** on a queued message in a stopped chat starts the queue from that message. Agents could only start a held queue in order. `t3_queue` `resume` now takes an optional `queuedRunId` and starts the queue from that message, the way **Send now** does.

## 2026-11-13 — Agents can resume a held queue

- After a failed or stopped turn, T3.CodeShip holds the chat's queued messages until you press **Resume**. Agents had no way to do the same, so a helper such as Chat Doctor had to send the chat a new message to get it going. The `t3_queue` tool now has a `resume` action that releases the held queue the way **Resume** does, and its `list` says whether the queue is held.

## 2026-11-13 — A scheduled task no longer starts a second chat while its last one is still working

- A task that starts a new chat for each run, such as **Machine inbox**, started the next one on schedule even when the chat from its last run was still working, so two chats did the same work side by side. A scheduled time is now skipped while that chat is still working, including one a restart cut that has not continued yet. **Run history** says so ("The chat its last run started was still working."), and the next time after that chat finishes runs as usual.
- A shared task set to **One machine** also skips the time while its last chat works on another of its machines, and **Run history** names that machine. A queued message someone cancelled in that chat no longer makes another machine run the time again.
- **Once** tasks, **Run now**, webhook runs and tasks that post into one thread are unchanged.

## 2026-11-13 — /ship settles a chat whose work is already on main

- When the work a chat was asked to ship was already on main, `/ship` left the chat unsettled, because the skill settled only after its own push. It now treats "nothing to land" as landed: it cleans up the branch and worktree and settles the chat.

## 2026-11-13 — The Mac app is built on macOS 26

- Releases now build the Mac app on GitHub's macOS 26 machines, the macOS version upstream T3 Code builds its releases on. GitHub's macOS 15 machines gave this repository none for hours, so no update had been published since this morning.

## 2026-11-13 — Manual steps are reviewed by a machine that is connected

- While one of your machines was reconnecting, it could stay the one that reviews **Manual steps**, so every step showed "Could not reach the machine that reads ThreadPage." even though your other machines read ThreadPage fine. Reviews and the chats that carry out your decisions now go to a machine that is connected, and a review that loses its machine says "Could not reach the machine that reviews steps."

## 2026-11-13 — A chat whose turn failed no longer goes on working without its tools

- When a turn failed on a provider error, such as a Claude API error behind a Cloudflare block page, a notice from the agent's own background work queued behind it was held with your messages. Claude went on acting on such notices anyway, with no turn in the chat, so every T3.CodeShip tool refused it ("The calling provider no longer owns an active thread run") and it was offered no later notices. The notice now starts as the next turn; your own queued messages still wait for you.

## 2026-11-13 — An account can use its banked reset credits automatically

- Codex and Claude accounts that bank reset credits have a new switch in **Settings → Providers & models**: **Use reset credits automatically**. When a thread stops on that account's usage limit, or Claude holds its turn until the reset, and no other account or model continues it, the server redeems one credit and continues the thread on the same account. Every thread waiting on the account continues on that one credit. A limit that resets within 30 minutes is waited out, nothing is spent while the account's own limits still show room (such as ChatGPT's app limit) or while the account is off for the thread's project, and threads you stopped, snoozed or whose auto-resume you cancelled are left alone. The setting follows the account to your other machines.
- **Use reset** now frees the account at once for new threads and account switching. Before, a thread stopped by the limit kept the account marked as limited until its old reset time, so new chats were still steered away from it.
- When a reset is redeemed but the new limits cannot be read back yet, **Use reset** now reports the reset with a note to refresh. Before, it reported a failure for a credit that had been spent.
- A limited thread hidden by **Hide limited threads until the limit resets** now also moves to another account that gets usage back, and shows again when it continues, including when limited threads do not resume at the reset. Before, hiding it kept it on the limited account until the reset.
- Hiding a limited thread no longer replaces a snooze you set on it yourself. Before, the hide moved your snooze to the limit's reset, and continuing the thread early woke it.
- **Stop** now keeps a thread stopped while it waits to resume after a lost connection or to set up its worktree again. Before, the automatic retry still continued it. The same goes for an automatic continuation the server was about to send at the moment you pressed **Stop**, including one after a usage limit.
- Snoozing a thread right as T3.CodeShip restarts now keeps it snoozed. Before, the turn the restart cut could still continue, or start again, a moment after you snoozed it.

## 2026-11-13 — Updates arrive soon after GitHub has Mac build machines again

- When GitHub ran short of Mac build machines, a new version was retried twice and then waited for a scheduled retry that GitHub can delay by hours, so installed apps went hours without an update after machines were free again. A release whose only failure is a build that never got a machine is now retried as soon as GitHub gives up on it, for up to 6 hours.

## 2026-11-13 — Agents can turn on automatic updates, and a busy machine now installs them

- `t3_environment_read` reports **Install updates automatically when idle** (`installUpdatesAutomatically`), and `t3_environment_preferences_update` sets it, on every machine with `allMachines`, under the same policy checks as the Settings toggle.
- A machine that always has a chat running, such as one with scheduled runs, never became idle, so it never installed a release. After 2 hours of waiting, an automatic update now installs as soon as no background work is listed; running chats resume after the restart.

## 2026-11-13 — A chat that was starting when the computer slept starts again by itself

- A chat or scheduled run that was starting when the computer went to sleep could fail seconds after it woke, for example with "Claude timed out while registering its MCP tools", and nothing ran it again. Startup deadlines now count only the time the computer is awake: Claude's MCP setup and wake start, the 5 minute limits on opening a session and loading or resuming a conversation, ACP agents such as Grok loading a session, OpenCode's server start, and Pi and Muse Code requests.
- When a start still fails before the agent got the message, because the computer slept or the connection dropped, the same message now runs again by itself once the network answers, on the delays a chat stopped by a lost connection resumes on. The agent sees it once, not as a "continue" note.

## 2026-11-13 — Development and CI use the same Node version

- Commands run inside the server package now use the repository's pinned Node version, keeping local database tests on the same SQLite version as CI. The supported Node versions for installed `t3` users are unchanged.
- Development checks catch packages that select a different Node version. CI also runs persistence and migration tests on the newest supported Node to catch SQLite changes before release.

## 2026-11-13 — Accounts that must sign in to an MCP server again are passed over, and run history says why a run moved

- Scheduled tasks and Auto chats no longer start on an account that must sign in to an MCP server (such as ThreadPage) again while another account with room is signed in. Before, a task naming that account ran for hours without the server's tools and did nothing, once the other account's usage limit ended. Delegates and agent launches prefer accounts whose sign-ins are in place too, even when the parent chat runs on the account that needs one. When every account needs a sign-in, the chat stays where it is. This follows **Switch accounts at usage limits**.
- **Run history** now says why a run started on another account: the task's account was out of usage, was signed out, or needs to sign in to a named MCP server again, on web, desktop and mobile.
- See [Switching accounts at usage limits](user/thread-sidebar.md#inspect-agent-work).

## 2026-11-13 — A one-machine task no longer skips a time because another machine ran the one before late

- A shared task set to **One machine** could skip a time on every machine. When the first machine was off, another machine could take the previous time over late and still be running it when the next time came due. The next machine in the order took that run for the new time's, so it waited for it or skipped, and nobody ran the new time.
- Machines now say which time each run, no-work skip and run-condition check is for, so another machine counts only a run of the same or a later time. **Run now** and webhook runs count for no time. A machine on an older version still counts by when its run started.
- A run names its time from the moment it starts, even when its run history could not be saved.
- Upgrading a database from a much older version on Node 26.13.1 or later no longer turns saved model options into text.

## 2026-11-13 — `t3 up` waits for the restarted server, so `t3 pair` works right after it

- `t3 up --lan` restarted the background service and told you to run `t3 pair` before the server was listening, so `t3 pair` run at once failed with "No running T3.CodeShip server found". `t3 up` now waits until the restarted server serves, and so do `t3 service install`, `t3 service restart`, `t3 update --yes` and `t3 doctor --fix`. Before, only turning on T3 Connect waited.
- When the server has not started within 2 minutes, these commands say so, name the log to read, and exit with an error instead of reporting success.

## 2026-11-13 — A scheduled task waits for the network before it gives up on its prompt file

- A scheduled task whose prompt comes from a file in the repository failed when it ran right after the machine woke, because Git could not reach the remote yet. It now waits for the network and reads the file again, on the same delays a chat stopped by a lost connection resumes on. It fails only when the network is not back after 5 minutes, or the read still fails once it is, and **Run history** says which. A missing, empty, binary or too long file still fails at once. The task still runs once: **Run now** reports it as running while it waits, and a task paused or deleted meanwhile does not run.
- When Git cannot fetch for a prompt file or a pull request's review guide, the error now names the cause, the step that hung and what Git said.

## 2026-11-13 — Codex chats no longer stall for minutes after a restart

- After T3.CodeShip restarted, every Codex chat on a machine could stop for one to three minutes at a time: resumed chats waited to start and running chats showed nothing new. When Codex sent an update about a turn from before the restart, such as its token use, T3.CodeShip waited for that turn to begin before it read Codex's next message, and all Codex chats on a machine share that reader. An update about a turn T3.CodeShip is not running is now set aside at once.
- The server log now warns, naming the message, when handling one Codex message holds up the others for a second or longer.

## 2026-11-13 — A provider's status says why its CLI failed

- When Claude's account check fails, **Settings → Providers & models** now shows the first line the CLI printed, such as an invalid settings file. Before, it said only that the CLI failed while checking account status. Pending Consumer Terms still say how to accept them.
- When Claude, Grok, Pi, Muse Code or fx is installed but `--version` fails, the status now ends with the CLI's own reason too.
- Codex and OpenCode statuses already showed the CLI's error, but in full. They now show the same single line, and an OpenCode server that exits while starting no longer puts all of its output in the status.
- The reason is one line of at most 240 characters, with home folder paths, emails, tokens, keys and sign-in links removed. The server log keeps the same redaction.

## 2026-11-13 — A linked machine on an older version refuses options it does not have

- An agent's call to a linked machine on an older version ran without the options that version does not have yet, such as a new thread setting, and reported success. The call now fails and names those options and the machine's version, so you know to update it. Calls that pass only options it has work as before.

## 2026-11-13 — Codex no longer shows as not installed after T3.CodeShip updates it

- When T3.CodeShip updated Codex or another provider CLI, a status check that ran while the installer had the CLI moved aside could leave the provider marked **not installed**. Agents and scheduled tasks then could not use it: `orchestrator_capabilities` reported it unusable and delegated tasks to it failed. The check after the update reused that result for 30 seconds. An update now drops it, so its own check finds the new CLI.
- A provider marked not installed, failing or signed out is now checked again when no window is open. The first check comes after the usual provider status interval, and later checks come less often, at most an hour apart, until it works. Before, a server with no window open never checked it again. OpenCode marked not installed is now checked again too, so an OpenCode CLI you install later is found without a manual refresh. A rejected OpenCode server password is still not retried in the background.
- Agents get a fresh answer. `orchestrator_capabilities` checks such a provider again before it reports the provider unusable. `delegate_task` with only `driverKind` checks that driver's accounts again before it refuses. Agents that ask at the same time share one check.

## 2026-11-13 — `check:changed` runs in several worktrees share the machine instead of overloading it

- `vp run check:changed` sized its parallel steps for the whole machine on every run, so several agents checking their worktrees at once ran many times that many typechecks and test workers. The machine ran out of memory and CPU, and tests that pass alone timed out or failed. Runs in every worktree of a repository now draw from one budget: a step starts once a slot is free, and a run that finds every slot taken says so and waits. The test step counts its workers against the budget too, and each package's typecheck is its own step.
- A step's time limit now counts from when it gets its slot, so time spent waiting for another run never ends it as `TIMEOUT`.
- The peer link request tests no longer race a three-second link check against the clock, which made "a link back the box does not make still links it" fail on a busy machine.

## 2026-11-13 — A Claude agent's background wait no longer fails while Claude is busy

- `t3_background_wait` in a Claude chat could fail with "Failed to update the awaited background work" when it marked running work while the chat was handling a burst of Claude messages or a slow one, such as reading a workflow member's transcript. The mark now takes effect at once, and the chat's list of running background work shows it as soon as those messages are handled.

## 2026-11-13 — Screen readers hear every status a pinned task row shows

- A pinned scheduled task in the sidebar, on web, desktop and mobile, now tells a screen reader when it runs next or last ran, alongside its run status and a skipped run with its reason. Before, the row showed "in 2h" or "5m ago" but its spoken label left the time out. The spoken label names the date and time, such as "Next run Nov 13, 3:00 PM", so it stays right while the row stays on screen.
- On mobile the spoken label also names the task's schedule, which the row shows under its title.

## 2026-11-13 — An account that works again stops being marked limited, and its stopped chats continue

- A Claude or Codex account stayed marked as usage-limited, and new threads, delegates and Auto avoided it, while runs on it were working again. Only a run that had finished cleared the hold, so a long run that started fine after the limit kept it until it ended or the five-hour hold ran out. A run on that account that started after the refusal now clears the hold as soon as it gets an answer. A refusal that is still true keeps holding the account.
- A chat stopped by the limit and set to **Resume at reset** now continues where it stopped, within a minute, once its account takes that model again before the reset: a later run there gets an answer, or you press **Try again**. No other account is needed. Before, it waited for the reset, or moved only when another model or account had room. A chat that already moved on since the stop is not resumed again.
- Agents that resume stopped chats with `t3_thread_send` can pass `continuationOfRunId`. The send then fails when the chat was already resumed from that run, so a chat is never continued twice.

## 2026-11-13 — A chat sent again after a restart starts, or fails with the reason

- After a restart, a chat whose message was sent again could stay in **Starting** for good, most often a delegated task. Every chat the restart cut starts at the same time, and a few agents that were slow to start held every worker, so the rest never reached their agent. The server now runs more starts at once and keeps workers free for other work while agents start.
- An agent that does not open its session, or load or resume its conversation, within 5 minutes now fails that message with the reason, as does a message whose last start attempt fails. Before, the chat stayed in **Starting**, and a parent waiting on that delegated task waited too.
- A delegated chat that the restart cut in the middle of its work now continues after the restart. Before, it stayed stopped whenever its parent chat recovered first, and its stopped background work was reported on the parent instead.
- A resumed agent is now told the delegated tasks its cut turn started, with their task and chat ids, so it checks on them instead of delegating the same work again.

## 2026-11-13 — An update you start waits for a chat's running tool calls and subagents

- **Update when it finishes** and the other updates you start from the update button, **Update everything** or a server's update now also wait while a chat is running tool calls or subagents, until that chat has none running. Before, a Safe update with no background work installed at once and cut those calls halfway, and the calls queued behind them never ran. A chat that keeps working holds the update only until its first moment between calls, and a chat that is only answering, waiting for your answer, or waiting for another chat does not hold it.
- The Safe update and the waiting update list these calls under **Waits for running tool calls**, apart from background work.
- When a restart still cuts a chat's tool calls, through **Update now** or a crash, the resumed chat is told which calls stopped or never started, so it checks them before running them again.

## 2026-11-13 — Scheduled tasks skip a run while every account they need is out of usage

- A scheduled run no longer starts when every account it could use is already out of usage, where before it started a chat that stopped at once or spent its tokens and then failed on the limit. **Run history** lists the time as skipped and says until when the accounts are limited, and the skip doesn't count as a run. A **Once** task moves to that time instead.
- A task that hands work to other providers, such as a Claude task that delegates to Codex, can name them under **Hands work to** in its editor, on web, desktop and mobile. Its runs are also skipped while every account of one of them is out of usage. Agents set it with `schedule_task` (`delegateProviders`).
- T3.CodeShip reads a limited account's usage again at most once an hour, so a limit that ends early frees the next run. A shared task set to **One machine** leaves such a time to the next machine in its order. **Run now** and webhook runs always start.
- See [Skip runs while accounts are out of usage](user/project-settings.md#skip-runs-while-accounts-are-out-of-usage).

## 2026-11-13 — A shared task that runs on one machine no longer runs on several at once

- A shared task set to **One machine** could run on every machine for the same time. When a project had no saved machine order, each machine counted itself first, so they all started together. A machine that could not reach the machines ahead of it also ran the task anyway, and so did one whose link only timed out while the machine ahead was still running it.
- A machine missing from the order now saves it with itself and its linked machines added, sorted by their ids, so every machine counts the same machines once the order has reached them all, within minutes. Each time is claimed on every machine a machine can reach, and a machine runs the task only when more than half of the machines recorded its claim (of two machines, the first alone is enough). When too few answer, the time runs nowhere instead of twice, and **Run history** says too few machines answered. A fixed time is claimed by its local hour, so machines in different time zones, which reach it at different moments, claim the same time, and every machine, the first included, also asks the others whether they already ran it.
- A machine takes over a time from another only when that machine's own claim agrees: once that machine gave the time up, or its run of it failed after its chat started. A machine that is slow to start the run, or stops answering while it runs it, keeps it, and a claim stays in place after a later time is claimed. Links between these machines need more than read-only access, since a claim is written there.
- The task editor now shows the machine order the machines actually use when the project has none saved.
- See [Shared scheduled tasks](user/project-settings.md#shared-scheduled-tasks).

## 2026-11-12 — An agent is told when its background subagents end with its process

- A Claude chat that waits on a background subagent is now told when the agent process running it ends: on its own, with **Stop**, **Stop and send**, **Edit from here** or **Retry**, or when its session is closed. Before, these closes recorded only the chat's background commands and monitors, so the chat could keep waiting for a subagent that would never report back, until the next server restart.
- The same rules apply as for a command it waits on: a process that ends on its own, or a session that fails or closes after a long time without activity, wakes the chat; in every other case the agent learns what stopped with your next message.
- The thread's notice about the stopped work lists the subagent too.
- A background subagent no longer shows as running after its agent's session was closed. Before, it stayed running until the next server restart.

## 2026-11-12 — Claude agents call `t3_background_wait` with the argument it takes

- Claude's instructions and the tool's description now tell agents to pass `taskIds: ["<task id>"]` to `t3_background_wait`. Before, they said to pass "its task ID", so agents sent `taskId` and every call was refused, leaving the thread out of Working while its tests or build ran.
- Three other agent texts named arguments their tools do not take, and now name the real ones: `device_open` takes `hostId` and `deviceId`, a prepared upload is sent to `t3_thread_send_attachments` as `attachments: [{ type, id, name, mimeType, sizeBytes }]`, and `preview_snapshot` no longer suggests it targets one element (`preview_act` takes `locator`).
- A test now fails when any agent instruction or tool description names an argument key its tool's schema lacks.

## 2026-11-12 — Scheduled runs retry a worktree fetch that timed out after a wake

- When a scheduled run started right after the machine woke from sleep, fetching the project's remote to prepare its worktree could get no answer within 30 seconds, and the run failed for good. A fetch that times out now counts as a lost connection, so the run waits for the network and tries again, as it already did when Git could not reach the remote.
- A failed fetch now says where the time went: how long each Git credential helper took or that it was still running, how long the transfer took, and Git's own last error lines with any credentials removed from URLs.

## 2026-11-12 — A failed background-work mark says why, and unknown ids no longer wait

- When `t3_background_wait` cannot update the awaited background work, the error now names the cause (for example a timeout) instead of only "Failed to update the awaited background work."
- Task ids that match no running background work come back as unmatched at once. Before, they queued behind whatever the agent's message stream was doing and could fail after 15 seconds.

## 2026-11-12 — Switch a Codex account's sign-in when ChatGPT's app limit stops it

- **Settings → Providers & models** now has a **Sign-in** choice for each Codex account: **ChatGPT sign-in** or **Codex's own login**, which ChatGPT's app limit does not stop. It works on any linked machine, from web, desktop and mobile. The first Codex account on a machine can turn on **Private login** to sign in apart from the Codex CLI's login there. Changing an account's sign-in releases its hold.
- **Usage → Limits** lists each held account under its provider with when the hold ends, **Try again**, and, for ChatGPT's app limit, **Switch sign-in**. The thread banner on web and the thread card on mobile show **Switch sign-in** too.
- **Manual steps** shows a Codex account the app limit stopped, with **Switch sign-in**, until a turn runs on it again.
- Agents can try a held account again with the new `t3_provider_retry_usage_limit` tool, on this machine or a linked one.
- See [ChatGPT's app limit](user/providers-codex.md#chatgpts-app-limit).

## 2026-11-12 — Agents can set a provider account's shared settings

- `t3_environment_preferences_update` takes `providerAccounts`, so an agent with full access can set the settings a provider account shares, such as a Claude account's **Auto-compact after**, without a manual step. It accepts only those fields (for Claude: **Auto-compact after**, **Compact idle threads** and custom models; for Codex, Cursor and Antigravity: custom models), checks each value the way the account's settings form does, and refuses a path, binary, home, launch argument or credential, an unknown account or an invalid value with a message that says why. A field's default value, such as an empty **Auto-compact after**, restores the default. Account settings and other preferences in one call are saved together or not at all.
- An added account's change reaches the machines that follow shared settings, as a change in the settings form does. A built-in account's settings stay on each machine, so `allMachines` refuses them and the agent sets each machine with `environmentId`.
- `t3_environment_read` lists each account with those settings and whether a change to it reaches the other machines.

## 2026-11-12 — Scheduled tasks can be grouped, paused by group and counted per group

- A scheduled task can have a **Group**, such as "Machine care" or "PolyBot delivery", set in its editor on web, desktop and mobile, or by an agent with `schedule_task` (`list_scheduled_tasks` returns it). A shared task's group reaches every machine.
- Once a task has a group, the **Scheduled tasks** page and the mobile **Tasks** tab list tasks under collapsible group headers, with tasks without one under **No group** last. Each header shows the task count, the next run, and the last 24 hours' runs, failures and usage-limited runs. Collapsed groups are remembered per device.
- **Pause group** turns off the group's running tasks, and **Resume group** turns back on only those, so tasks you had paused yourself stay paused. A group with shared tasks asks first, since they change on every machine.
- **Usage** has a **Scheduled task groups** section with each group's runs, failures, usage-limited runs and estimated cost for the selected period.
- Run history now keeps every run from the last 90 days, not only each task's last 50, so a frequent task's runs count in full over a long Usage period. Skipped runs are still trimmed as before.

## 2026-11-12 — An agent in a No-project chat can delegate to another machine

- `delegate_task` to a linked machine now starts the task in that machine's own **No project** when the chat it comes from is in No project. Before, it was refused with `target_required`, because a chat with no repository had nothing to match a project there.
- A target that names only `driverKind` now runs on the other machine's own account of that driver. Before, the task was sent with the calling chat's account id, which does not exist on the other machine. When the other machine has no account of that driver, the refusal lists the accounts it does have.

## 2026-11-12 — Prompt files: tests for binary and over-long files

- Maintenance only, with no change in behavior. Tests now check that a scheduled task whose prompt file is binary, or longer than a prompt can be, fails its run and names the file and the branch.

## 2026-11-12 — A turn whose checkpoint can't be saved no longer blocks the chat

- When a turn finished but T3.CodeShip could not save its checkpoint after every retry, the chat kept showing the agent as working and held every queued message until the server restarted, and the restart then marked the finished turn as cut. The turn now completes without a checkpoint and the next queued message starts. Going back to that turn is not offered, since it has no checkpoint.

## 2026-11-12 — Weekly and weekday scheduled tasks catch up a run missed while the machine was off

- A fixed-time task that runs on chosen weekdays, such as every Monday or Monday to Friday, now catches up a run it missed while the machine was off or asleep, as daily tasks already did: it runs once when the machine is back, unless its next run comes sooner. Before, such a task skipped the missed run, so a weekly task waited a whole week. Tasks where you turned **Catch up a missed run** off keep that choice.
- Agents can read **Catch up a missed run** with `list_scheduled_tasks` and set it with `schedule_task`.

## 2026-11-12 — Agents' thread and task lists use far fewer tokens

- `list_scheduled_tasks` now returns a short prompt preview and a hash for each task. Pass `includePrompt`, or a `scheduledTaskId` to read one task, for the full prompt. `schedule_task` no longer repeats the prompt you just sent.
- `t3_thread_list` returns a compact row per thread (id, title, link, status, model, last update, parent). Pass `fields: "full"` for every field.
- `t3_thread_read` returns `recentRuns` only on a thread's first page, or when `runLimit` is passed.

## 2026-11-12 — A scheduled task can read its prompt from a file in its project

- Under **Prompt** in a task's editor, **Read from a file** takes a path from the root of the project's git repository, such as `automations/daily.md`. Each run fetches the default branch of the project's remote and reads the file there, so a change pushed to that branch reaches the next run on every machine without editing the task. Saving reads the file once and shows the text it found and the commit it came from.
- A run that cannot read the file fails, and **Run history** names the file and the branch. It never runs text an earlier read found. Webhook tasks keep a typed prompt.
- Agents set it with `schedule_task` (`promptFile`, or `null` to type the prompt again), and `list_scheduled_tasks` returns it with the last read. `schedule_task` also takes `machineOrder`, so an agent can set the order in which a project's machines try its one-machine tasks.
- See [Prompt from a file](user/project-settings.md#prompt-from-a-file).

## 2026-11-12 — Screen readers hear when a pinned task's run was skipped

- A scheduled task pinned to the sidebar or the mobile thread list now tells a screen reader when its check found no work and skipped the last run, with the check's reason. Before, only the row's visible line and hover card said so.

## 2026-11-12 — Checks before landing run the tests that exercise a change

- Before T3.CodeShip work lands on main, its checks now also run the tests that reach a changed file through test helpers, such as an agent's recorded replay tests when that agent's adapter changes. Before, only the tests next to a changed file ran, so a replay test that no longer matched the adapter reached main unseen and failed on every later run.
- A check run whose changed files are edited while it runs now fails and asks to run again, instead of passing on code it never saw in its final state. Files the checks generate themselves only keep that run out of the cache.

## 2026-11-12 — A scheduled task's check can read and write ThreadPage

- A **Check before running** command can now use the machine's ThreadPage connection without seeing its token. While the check runs it gets `T3CODE_THREADPAGE_URL`, an address on the machine's own T3.CodeShip server, and `T3CODE_THREADPAGE_TOKEN`, a token that stops working when the check ends. With them it can list a folder's active threads with their status, description and last activity (`GET …/threads?folder_id=`) and add a note to a thread (`POST …/notes`). A check can now decide from ThreadPage whether there is work, and write a note on every run.
- The calls use the token saved in **Settings → Threads → ThreadPage** on the machine that runs the check, so save one on each machine whose checks use ThreadPage, with **Can add notes** access when a check adds notes. Refusals say why: no token on this machine, or ThreadPage's own status and error code, such as `write_not_allowed`, and how long to wait when it limits requests.
- See [Read and write ThreadPage from a check](user/project-settings.md#read-and-write-threadpage-from-a-check).
- A server started on one specific address (`t3 serve --host <address>`) is now reached on that address by Tailscale Serve and the managed tunnel. They used to point at 127.0.0.1, where nothing listened.

## 2026-11-12 — One rule decides which turn records stopped background work

- For contributors: a session that closes and a restarted turn now use the same rule to pick the turn that records the background work they stopped. Nothing changes in the app.

## 2026-11-12 — The updating guide says when a restarted turn hears about stopped work

- The [updating guide](user/updating.md) no longer says that **Stop and send** in a chat's first turn tells the agent about stopped background work only with your next message. The restarted turn is told in every chat.

## 2026-11-12 — A chat is told about stopped background work even when a turn starts at that moment

- An agent could miss the note about background work that stopped with its session when a new turn started while that session was still closing, or when the server had to retry saving what stopped. The note counted as told once any later turn finished, although no message had carried it. The server now records which message told the agent about each piece of stopped work, and keeps the note until a turn that carried it has finished.
- When you send a message while the agent's session is still closing, that message tells the agent about the work the session stopped. The server now records stopped work before it closes the session, which can take up to 30 seconds. If saving that record fails, the first message after it is saved tells the agent. Work recorded while a message is already being sent is told with the next one. It is not repeated once a turn that carried it has finished.
- A chat woken for stopped background work is now also told about work that was recorded after its wake was queued.
- A turn in which a running session only replays the output of a background task that reported sends the agent no message, so it no longer counts as telling it.
- When more than ten pieces of work stopped, each note names ten and later messages name the rest. Before, the rest were only counted.
- Stopped work recorded on a turn while it ran is no longer dropped when that turn finishes. A turn that starts again, after a steer or a restart, is told about the work recorded on it, so **Stop and send** in a chat's first turn now tells the agent in the restarted turn instead of with your next message.
- For contributors: `vp run check:changed` now runs an agent adapter's recorded replay tests when the adapter changes.

## 2026-11-12 — Several chats of one Claude account no longer sign it out of ThreadPage

- An MCP server whose sign-in renews every hour and replaces its refresh token each time, such as ThreadPage, could sign a Claude account out while several of the account's chats ran. Claude renews in the last five minutes, and when one chat's renewal was slow, another stopped waiting for it and renewed on its own with a token that had just been used, so the server ended the sign-in. T3.CodeShip now has Claude renew each account's MCP sign-ins four minutes before they end, while the old one still works, by running `claude mcp get` for the server, so the chats no longer renew one at the same moment. When a sign-in has already ended, for example after the computer slept, the chats that start then wait a few seconds for one renewal instead of each renewing it.
- An added Claude account's folder no longer links Claude's lock files from `~/.claude`. A linked lock was left pointing at nothing once the main account released it, and the account then renewed its sign-ins without Claude's lock. Links left by earlier versions are removed.

## 2026-11-12 — A scheduled task can check for work before it starts a chat

- A scheduled task can carry a **Check before running** command. T3.CodeShip runs it before each scheduled run, in the project's folder on the machine that would run the task. Exit code 0 starts the chat as before. Exit code 10 starts nothing: no chat and no thread, and **Run history** lists the time as skipped with the reason the command printed (its last line, or the `reason` field when that line is JSON). Any other exit code, no answer within the time limit (60 seconds unless you change it), or a command that cannot start still starts the chat and records that the check failed, so a broken check never hides work.
- The command is one program with its arguments and no shell, so the same text works on Windows, macOS and Linux, and a word that starts with `~/` is under the home folder: `node ~/scripts/has-work.mjs`. The task's row shows the last skipped time and its reason without opening a chat. **Run now** ignores the check, and webhook tasks have none.
- For a shared task that runs on **One machine**, a time one machine skipped for no work counts as done, so the next machine in the order does not run it, and its run history says that machine found no work. Moving or duplicating a task to a machine on an older version asks you to remove the check first instead of dropping it.
- Agents set and clear it with `schedule_task` (`runCondition: { command, timeoutSeconds }`, `null` to clear) from a chat with Full access that is not in Plan mode (a narrower agent can no longer change or delete a task that has one), and `list_scheduled_tasks` returns it with `lastSkipped` and, while it runs, `checkingSince`. The same list now returns a one-machine task's `machineOrder`, and for a shared task `definedOn` and `definedAt`: the machine whose save is its current definition, and when.
- See [Check before running](user/project-settings.md#check-before-running).

## 2026-11-12 — A restarted turn is told what background work its agent process lost

- **Stop and send** on a running Claude turn, and a turn moved to another account because of a usage limit, close the agent process with the chat's background commands and monitors. The restarted turn is now told which of them stopped. Before, that was recorded nowhere, and the agent could wait for a command that no longer existed. In a chat's first turn the agent is told with your next message instead.
- The thread shows it as a **Turn restarted** notice that lists the stopped work.

## 2026-11-12 — Going back in a chat never leaves a later turn behind

- **Edit from here** and **Retry** now go back past every later turn whose agent has finished, including a turn that has just ended and whose file snapshot is not saved yet. Before, such a turn could stay in the chat after the conversation and files went back past it, and going back to just before it said "The thread has changed. Select a message to rewind again."
- Going back while a later turn is still running is refused with "A later turn is still running. Stop the agent, then try again." The buttons are already off while the agent works, but a window that had not caught up yet could still send the request, and with some providers the conversation went back while the turn's work stayed in the chat.

## 2026-11-12 — Each stop of a chat's background work keeps its own notice

- When a chat's background work was stopped more than once before its next turn (for example its agent process ended, then its session was closed), the thread showed only the latest notice, and a scheduled task's run took that later time as when it stopped. Such a run could then resume although a newer run of its task had already replaced it. Each stop now keeps its own notice, listing the work it stopped, and a scheduled run is judged by when its work first stopped.

## 2026-11-12 — Shipping removes the chat's worktree for good

- When an agent lands finished work, it now removes the chat's worktree while it waits. Before, it removed the worktree in the background, and the notice that the removal had finished woke the chat, which rebuilt the worktree and its branch from main.

## 2026-11-12 — Auto-resume continues a thread as soon as its next model has room

- A thread stopped by a limit that holds only one model, such as Claude's weekly Fable window, now continues by itself as soon as its next turn can run a model the limit does not hold: an Auto thread whose Auto model is another one, or a thread you switched to another model. Before, **Resume at reset** waited for the stopped model's own reset, days away for a weekly window, although the thread could run on another model right away.
- When that model is limited too, the thread continues when that model's limit ends, if that comes before the stopped model's reset.
- A thread you moved to another account after it stopped is no longer resumed at the reset, which the server already refused; you continue it yourself, as before.

## 2026-11-12 — Finished T3.CodeShip work lands by itself

- Agents working on T3.CodeShip now land finished work on main once its checks pass, so fixes reach the next release without you typing `/ship`. This covers chats you start, follow-ups agents start, and requests sent from ThreadPage.
- Work stays on its branch when you asked for a pull request, a review first or no push, when a check keeps failing, or when it waits on a money decision. The agent's report says which.

## 2026-11-12 — An agent is told when Stop, a rewind or a crashed turn ends its background work

- **Stop** on a Claude chat closes its agent process, which ends the chat's background commands and monitors. The agent is now told what stopped with your next message, also when you stopped a chat that was only waiting on that work. Before, it could go on waiting for a command that no longer existed. Nothing starts by itself after a Stop.
- When a Claude agent process ends in the middle of a turn, the turn fails as before, and your next message now also tells the agent which background work went with it.
- **Edit from here** and **Retry** close the agent process too. The agent is now told about the stopped work it started before the point you returned to. Before, the thread could also keep showing that work as running until its next turn ended.
- After **Edit from here** or **Retry**, the agent is no longer told about lost background work that the removed messages had started. Before, a restart or a closed session during those messages could leave a note that asked it to start that work again.
- The thread shows each case as a notice that lists the stopped work: **Chat stopped**, **Conversation rewound** or **Agent process ended**.

## 2026-11-11 — Pick how to handle a manual step and a chat carries it out

- On the **Manual steps** page, each suggested solution of a step now has **Choose**, and **Other…** takes a decision in your own words. Either one starts a chat under **No project** whose first message is the step and your decision, and opens it, so the agent carries the decision out and records the result in the step's ThreadPage thread. The chat runs on the step's own machine when the app is connected to it, otherwise on the machine that reviews steps. On mobile, the step's sheet has the same buttons and a **Your decision** field. Before, a step's review could only be read, and acting on it meant replying in ThreadPage or starting a chat by hand.

## 2026-11-11 — A chat is told when its background work stops with its agent's session

- A chat that waits on background work (a command it marked as waited on, a background task, a monitor or a subagent) is now told when its agent's session fails or is closed after a long time without activity. With **Settings → Threads → Recovery → Continue threads after restarts** on it also continues by itself, once: if the work it restarts goes quiet for hours again, the chat waits for your next message instead of repeating. Before, the server dropped that work without a word and the chat waited for a result that never came.
- When you or an agent close the session, the stopped work is recorded without starting a turn, and the agent is told with its next message. That covers a forced stop, a sign-out, archiving or settling the thread, and a change of account, access mode, workspace or provider. After a move to another account the agent is told there too, since it continues the same conversation; after a switch to a different provider it is told when the thread returns to the first one.
- The thread shows it as a notice, **Agent session closed** or **Agent session failed**, that lists the stopped work.
- A chat whose latest turn was a `/compact` is now woken for lost background work like any other chat. Before, that wake was dropped and the chat waited for your next message.
- An agent process that ends on its own now always leaves the thread without stale background work, also when it ended at the same moment as another update from it. Before, the thread could keep showing work that no longer existed until the next restart.

## 2026-11-11 — ChatGPT's app limit is named, and a stopped Codex account is tried again

- When ChatGPT stops a Codex account that connects through ChatGPT while the plan still has room (the account's windows show none used up), the thread now says "ChatGPT's app limit stopped this account" with the plan's remaining percent, instead of a plain usage limit. No ChatGPT setting lifts this limit; the message points to signing the account in with Codex's own login.
- Such an account is held for an hour and then tried again by the next turn, instead of until the plan's weekly reset. **Try again** in the thread's banner releases the account at once.
- `orchestrator_capabilities` marks `limitedUntilEstimated` when an account's `limitedUntil` is T3.CodeShip's guess and not a reset ChatGPT or the provider reported.

## 2026-11-11 — Updates install when idle on a Mac with every window closed

- **Install updates automatically when idle** worked only while a CodeShip window was open. On a Mac the app keeps running after its last window closes, so a closed window meant no update installed until someone opened one. With every window closed, the app now downloads a found update and installs it once no chat is answering and no background work would be cut, checked again right before the restart. With a window open nothing changes, and the update button still shows the wait.

## 2026-11-11 — Codex's own sign-in works without `codex` on PATH

- A Codex account that uses Codex's own ChatGPT sign-in ("Use existing CLI") with an empty **Binary path** showed **Not found** on a machine with no `codex` on `PATH`, although T3.CodeShip had its own copy of Codex. Such an account now runs the `codex` on `PATH` when there is one and T3.CodeShip's own copy otherwise, for its status, chats, sign-in and sign-out, MCP servers and plugins, and generated titles and commit messages.
- When the machine has neither, the account's settings offer **Install Codex**, which downloads T3.CodeShip's copy; nothing is downloaded until you choose it.
- A **Binary path** you set yourself is used as before, and still reports **Could not start Codex CLI** with that path when it cannot run.

## 2026-11-11 — An agent can hand a child a worktree of another local repository

- `delegate_task` with `isolation: "worktree"` and `target.projectId` of another project on the same machine now starts the child in a new worktree of that project's repository, from its default branch. Before, such a task was refused and coordinators fell back to making checkouts in the shell. Without `isolation: "worktree"` the refusal now names this option.

## 2026-11-11 — A restart wakes a chat that waits on a background command

- A chat that ended its turn to wait on a background command it marked as waited on (or on a background task, monitor or subagent) is now told and continues after a restart even when the agent's process stopped a moment before the server did, as an update on Windows or a service restart can do. Before, the server forgot that work in its last moments, so the chat got no note and sat idle until someone sent it a message.
- The same now happens when only the agent's process ends while the server keeps running: the chat is told its background work stopped and continues, instead of waiting for a result that never comes.
- The thread shows what happened: a notice (**Server restarted**, **Server shut down** or **Agent process ended**) lists the background work that was stopped and says when the chat was waiting on it, so you can read it later without the server log. The note the agent gets now says the work stopped because the server restarted or its process ended.
- A scheduled chat that waits on background work is no longer skipped as "a newer run replaced this one" when the task started its next run while the chat was still waiting. It is skipped only when the task moved on after the work was stopped.
- Known limits: a restart that happens while this fix is not yet installed cannot be repaired afterwards, and background work stopped because a new turn replaced the agent's process is still not reported.

## 2026-11-11 — A linked machine can be added to the app's machine list

- Linking a machine for agents never put it in the machine list at the bottom-left of the sidebar, and nothing said so. The `t3 environment link` and `t3 environment list` output and the agent link tools now say it is linked for agents only. In **Settings → Machines & access → Linked environments**, a linked machine missing from the list is marked, with **Add to this app**: one click over T3 Connect, otherwise a pairing code from that machine.

## 2026-11-11 — Agent shells can open the app and `t3code://` links again

- Agents and the shells they start no longer inherit the desktop app's Electron-as-Node switch (`ELECTRON_RUN_AS_NODE`). Before, opening the desktop app, a `t3code://pair` link, or another Electron app such as VS Code from a chat started it as plain Node, which exited without showing anything. The `t3` command line is unaffected.

## 2026-11-11 — Accounts and device settings follow your machines

- **Add an account once.** On machines that follow shared settings, adding, renaming, recoloring, turning off or removing a Claude, Codex, Antigravity or Cursor account reaches your other following machines, where it shows **Sign in** in **Manual steps**. Sign-ins, keys, folders and other local details never travel. An account removed elsewhere is deleted here only when it holds nothing of this machine's own; otherwise it is turned off and kept.
- **Device settings follow you (optional).** Turn on **Use the same appearance and layout on all my devices** in **Settings → Appearance** on each desktop or browser. Fonts, sizes, sidebar layout, confirmations, diff and chat preferences, language and notifications then match across them. A device turning it on for the first time takes the settings the others already share.

## 2026-11-11 — The Tailscale HTTPS row says why it cannot set up

- **Settings → Connections** now tells a missing Tailscale CLI (**Tailscale CLI not found. Install Tailscale…**), a logged-out client (**Log in to Tailscale…**) and a stopped one (**Start Tailscale…**) apart. Before, all three read **Start Tailscale**, even when starting it could not help.

## 2026-11-11 — Tools installed after T3.CodeShip started are found on Windows

- On Windows, T3.CodeShip now reads the system and user `Path` from the registry whenever it prepares its environment, so a tool installed or upgraded while the app was already running (with winget, or by an agent) is found without signing out. Before, an app started after an upgrade could keep a `Path` without the tool until you signed out.
- The Tailscale HTTPS row finds a running Tailscale even when its folder is missing from `Path`, by also trying `Program Files\Tailscale\tailscale.exe`. Before, it kept saying **Start Tailscale** while Tailscale was connected.

## 2026-11-11 — Settings that follow your machines, and sign-ins in one pass

- **Shared settings work across your machines.** Turn on **Follow shared settings** in **Settings → Machines & access** on each of your machines. Settings saved for all environments then go only to the machines that follow, including ones that were off at the time, and a machine that never opted in, such as a work machine, is never changed. Changes pass through machines that have their own newer edit, the edited machine's server stamps each change, and mobile saves the same way as web.
- **Sign in to all.** When a machine has several sign-ins waiting in **Manual steps**, **Sign in to all** walks through them in one window, accounts before their MCP servers, on web and mobile.
- **Updates install themselves when idle (optional).** **Install updates automatically when idle** in **Maintenance & about → Updates** installs a new release once no chat is answering and no background work runs, on the desktop app and on servers run as a service.
- **Link machines both ways.** Linking a machine with full access can also let it reach this machine in the same step, from **Linked environments** or from an agent's link card.
- **Scheduled tasks leave machines out reliably.** Agents can set which machines a shared task skips, and changing a task no longer clears its excluded machines.
- **Development servers keep your logins safe.** A dev server uses its own provider folders, so it never refreshes your real Claude, Codex, Grok or Pi login.

## 2026-11-11 — Runs move off a Claude account whose login failed

- When Claude rejects an account's login, for example after a refresh token was refused while the PC was off, that account now shows as signed out in **Providers** with its `claude auth login` command, and in **Manual steps**, as soon as the first run fails. Before, it kept reading as signed in and every run sent to it failed at once until you signed in by hand.
- While an account is signed out, Auto, **Switch accounts at usage limits**, scheduled tasks and delegated tasks use the next Claude account that can run the model. A chat that failed on it before its agent did any work starts again on that account with the same message, unless the scheduled run's time has passed. It counts as signed in again after you sign in (in a terminal or in T3.CodeShip), or after a run on it works, with no restart.
- A scheduled run whose account is signed out, with no other Claude account that can run it, uses your **Fallback model** from **Models** when that can run it. Known limits: other chats and agents do not use the fallback model, and a chat whose message had attachments waits for you instead of moving. With no account or fallback able to run, the run still fails, but the sign-in is already listed in **Manual steps**.

## 2026-11-11 — A restart no longer loses a chat's first message

- When a restart cut a chat before its agent received the message, for example while its worktree was being prepared, a later message no longer starts without it. A message you or an agent send, **Resume** or **Send now** first sends the cut message again, in the worktree it asked for, and the new one follows. This works with **Continue threads after restarts** off too. Before, the agent got only the later message, worked in the project folder instead of the worktree, and could pick up another chat's task as its own.

## 2026-11-11 — Scheduled-task tools say a model needs a provider

- The `schedule_task` tool now advertises its `modelSelection` as it is decoded: `instanceId` (the provider instance, for example `codex`) and a non-empty `model` are required, `options` is a list of `{id, value}`, and `autoAccount` is a boolean. Agents no longer send a model without a provider and get the update rejected. The old `provider` field is no longer accepted in this tool's input; stored selections still read it.

## 2026-11-11 — Manual steps get an AI review with suggested solutions

- Every manual step from ThreadPage now gets an AI review on its own: whether it really needs you or an agent could do it, a short summary, and up to three ways to get it done, best first, with the exact command to copy when there is one. Open a step from the details column or the sidebar to see its review on the Manual steps page; on mobile, tap a step. A bot icon marks steps the review says an agent can do.
- A new note in the step's ThreadPage thread brings a fresh review. **Review again** asks for a new one. Reviews use your text generation model and are written once per step on one of your machines, so every device shows the same review.

## 2026-11-11 — Restarts resume every scheduled run they cut

- A scheduled task whose runs overlap, such as one that starts every 30 minutes while earlier runs are still working, no longer loses its older runs to a restart. A restart used to resume only the newest run and settle the rest with "Skipped: a newer run … replaced this one", which also stopped their delegated tasks. Now each run resumes unless a newer run of the task started, or its next scheduled time came, while it was stopped.
- After a crash, a cut run counts as stopped from the server's last activity, not from when it came back, so runs cut by a long outage still stay stopped.

## 2026-11-11 — Fewer settings and fewer sign-ins by hand

- **Links renew themselves.** Linked environments no longer expire every 30 days while both machines run this version and reach each other in the last 10 days before expiry. A renewed link keeps its access, and revoking it on the other machine still ends it.
- **Sign-ins you can see coming.** Each Claude account shows when its login ends, warns a week before, and offers **Sign in again**. Signed-out accounts, ending or expired logins and MCP servers that need sign-in appear in **Manual steps** on every machine, even without ThreadPage, each with a button that opens the fix. Mobile can sign an MCP server in.
- **One-year Claude token.** A Claude account can sign in with **One-year token** (`claude setup-token`): no renewals for a year and no lost refreshes, but no claude.ai connectors in its sessions. **Use regular sign-in instead** switches back.
- **Models in one place.** Every model role is on one **Models** list in **Providers & models**, with "Same as default" and "Same as titles" where a role follows another.
- **Fewer controls.** Usage limits are one choice plus a hide switch, inside one **Recovery** section on **Threads** with network and restart recovery. Provider updates are Off / Notify / Install automatically, and notifications are one row. Cleanup rules, background polling and Diagnostics each have one place on **Maintenance & about**, snooze options edit in a dialog, Appearance holds only appearance, and keybinding conditions read in words. Old links still land on the moved rows.

## 2026-11-11 — Agents run terminal commands on linked machines

- An agent can now type into a terminal on a linked machine, such as your PC from your Mac, to run commands there and get back what they print. It uses a thread on that machine, so you watch the terminal in that thread's terminal panel. It needs a link paired with **Full access**, an agent thread in Full access, and **Agent terminal access** set to **Read and run commands** on the other machine; otherwise the agent is told which of these is missing.
- An agent allowed to run commands no longer asks you to open a terminal first: when the thread has none running, it opens one in the thread's folder.

## 2026-11-11 — Restarts resume every chat they cut

- A chat a restart cut before its agent received the message, while its worktree was being prepared or its agent was starting, now starts again on its own with the same message, model and worktree, instead of staying cancelled. The thread notes that the message was sent again, and no copy of it appears. When the restart came while the message was being sent, the agent is told it may have it already, so it does not repeat work; a `/goal` command in that state is not sent again. A cut delegated-task result is offered again once, as before. Scheduled runs whose window has ended, and archived, settled, snoozed or stopped chats stay as they are.
- Messages queued behind a chat a restart cut never start ahead of its resumed turn, also when an older turn's bookkeeping finishes first. If the resumed turn fails, they wait for you, as after any failure.
- An approval or secret request the restart cancelled no longer keeps the chat from resuming: the agent asks again. A question stays open for your answer.
- If `settings.json` cannot be read, chats still resume after restarts unless the file sets **Continue threads after restarts** to off.

## 2026-11-11 — Queued messages run after a restart resumes the thread

- When the server restarts or shuts down mid-turn, messages you queued no longer wait for you to press **Resume**. The interrupted turn resumes first, and once it finishes the queue runs in order. With **Continue threads after restarts** off, or after you press Stop, the queue stays held as before.
- An interrupted `/compact` now compacts again after the restart instead of being dropped, so a message queued behind it still gets the compacted context.

## 2026-11-11 — Machines and projects stay in place

- Machines keep one order everywhere they are listed: this machine first on web and desktop, then the rest by name. A machine going offline or reconnecting no longer drops to the bottom and jumps back.
- Projects always keep the order you set by moving their folders, on web, desktop and mobile, in the sidebar, the Projects page, project filters, project pickers and the command palette. New activity no longer reshuffles them, and the project you are in no longer jumps to the top of a project picker. **Settings → General → Project order** is gone, since there is now only one order. Projects you have not moved show in the order they were added; drag a folder on web or desktop to arrange them.

## 2026-11-11 — Pinned threads get their own section

- Pinned threads now sit under a **Pinned** header with a count, like Scheduled tasks, and list one line each instead of full cards. Click the header to collapse or expand the section; the sidebar remembers your choice. While it is collapsed, the thread you have open still shows, and dragging a thread onto the header pins it after the others.
- A thin rule separates pinned threads from active ones. The pin icon on each row now appears on hover, where clicking it unpins the thread.

## 2026-11-11 — Old releases repository retired

- The temporary second releases repository used for a few builds on 2026-11-07 and 2026-11-08 is retired. Releases are published only to GigaZoro/CodeShip, and nothing changes for users.

## 2026-11-08 — Automatic recovery skips outdated scheduled runs

- Scheduled-task runs no longer restart after a newer occurrence has started or their scheduled window has ended. Automatic recovery settles those chats with an explanation, preventing old runs from competing with current work. The latest run can still recover within its window, and ordinary chats recover as before.

## 2026-11-08 — Usage-limit checks stay fast as failed turns pile up

- Auto turns, agent launches and account routing no longer slow down as your history of failed turns grows: checking which accounts are out of usage reads only the usage refusals that can still hold an account (a reset still ahead, or no known reset within the last five hours), not every failed turn ever recorded. Which accounts count as limited is unchanged.

## 2026-11-08 — Limited threads move as soon as another account's usage window ends

- With **Switch accounts at usage limits** on, a thread waiting because every other account was out of usage now moves to the first account whose used-up usage window resets or whose hold ends, within seconds. Before, an account limited only by its usage bars, with no refused turn, could leave the thread waiting up to ten more minutes.

## 2026-11-08 — Auto limit holds expire and briefs take less context

- A usage refusal without a reset holds the account for five hours, or its shortest reported usage window when that is shorter. Named launches respect the same hold; fresh snapshots do not erase a recent refusal. A used-up usage window without a reset holds from when it was first seen used up, for at most that long. Usage → Limits shows the hold's end as the return time and stops showing the account limited after it.
- Provider-attributed model limits exclude only that model family, in Auto's brief too. They last until their reset; a completed run of that family lifts them early, however many other models ran since, and a run of another model no longer does. A later Claude limit that names no window keeps a model limit to its family. Driver-only delegates keep the parent's usable account and effort, and API-key coordinators keep their native models.
- Auto briefs use Claude's native model aliases, share effort choices across models, and go with every top-level Auto turn. Claude gets the turn's brief back when it compacts the conversation mid-turn. Codex's brief states the `reasoning_effort` values its native subagents accept. A failed limits read no longer prevents an Auto turn.
- Agents cannot set an own scheduled-task model and follow the default in the same request.
- Auto turns, agent launches and account routing no longer slow down as run history grows: checking an account's usage limits reads only its runs since the refusal.

## 2026-11-08 — Updates no longer wait for hours on busy chats

- **Update when it finishes** now installs once the background work listed when you chose it is done. Before, every new command or subagent a chat started kept the update waiting, so a chat working in rounds could hold it for hours. Work started later stops in the restart, and its chat restarts it when it resumes.
- A chat that is only waiting for another chat or a delegated task no longer holds an update. It resumes after the restart and waits again; the other chat's own work still holds the update when it runs on the same machine.
- The Safe update confirmation says this, and a waiting update counts only the listed work still running. On web, desktop and mobile.

## 2026-11-08 — Auto respects account limits and reviews on your primary models

- Auto and delegated work skip exhausted subscription accounts, respect project account settings, and keep models available when only another model's allowance is exhausted. Auto considers all eligible accounts and shows each model's own effort choices.
- Auto reviews use the primary model and effort you chose for each provider in Settings, preferring the provider that did not implement the change.
- Agents cannot replace a scheduled task's model with an unknown account or an unverifiable model. Startup usage refusals keep exhausted accounts out of Auto. Unknown-reset refusals clear when a newer usage check shows room or a later run succeeds; a launch that names the account can retry an unknown-reset refusal even after failed usage checks. Inherited accounts, role defaults and provider-only requests keep skipping those refusals. Known future resets and exhausted usage windows still block launches.
- Retrying an accepted delegation keeps its chosen account and model. Linked machines running older versions also avoid accounts with an unknown usage reset.

## 2026-11-08 — Scheduled tasks take less room in the thread list

- Each task in the **Scheduled** section is now one line, the height of a settled thread, with its run status or the time to its next run (such as "in 2h 30m") at the end. Six tasks take about 220px instead of 360px.
- Hover a task to see its schedule, next and last run, project and machine. With more than one machine connected, a small machine badge shows which one runs it.
- On web and desktop.

## 2026-11-08 — A found update stays on offer when GitHub stops answering

- When the desktop app had found a new version and a later automatic check failed, because GitHub timed out or dropped the connection, the update button disappeared until a check succeeded again. During a GitHub outage that could be hours. The update now stays on offer, with its release notes, until a check that does answer says otherwise.

## 2026-11-08 — Claude usage no longer counts a resumed chat's history again

- After a Claude chat was stopped, failed, sat idle or switched settings, its next turn counted every token the chat had used before as subagent and compaction ("other") usage, sometimes hundreds of millions of tokens in a few seconds. That turn's other usage is now left out as unknown, and later turns count only their own. Turns already recorded keep their earlier numbers.

## 2026-11-08 — Updates arrive after GitHub outages

- When a new version fails to build because GitHub is down, it is now built again every half hour until it is released. Before, it was retried twice within minutes, so after a longer outage no update arrived until the next change shipped.

## 2026-11-08 — Limited threads move to an account as soon as it has usage again

- With **Switch accounts at usage limits** on, a thread that stopped while every other account of its provider was also out now moves to the first one that gets usage back, the moment its limit resets. Before, a thread with **Resume at reset** scheduled, which is every limit stop while **Resume after usage limits** is on, waited for its own account's reset even when another account had room again, up to a week for a weekly limit. A thread you snooze or whose auto-resume you cancel still waits.

## 2026-11-08 — Counters on the sidebar rail

- **Threads** keeps its Needs you count, and hovering it now lists failed chats, usage limits, approvals and questions separately.
- **Pull requests** counts open pull requests linked to your threads that have failing checks, conflicts or requested changes.
- **Scheduled tasks** shows how many tasks' latest run failed, instead of a dot.
- **Extensions** counts MCP servers that failed or need sign-in when last checked. It reads the last list you opened, so it never starts a provider.
- **Manual steps** shows how many steps wait, highlighted when one is a money decision, and a red dot when ThreadPage cannot be read.
- **Settings** counts installed providers with an error or signed out.
- On web and desktop.

## 2026-11-08 — Hide Manual steps beside your threads

- Right-click the **Manual steps** header under Needs you or in the thread list and choose **Hide Manual steps**. The toast has **Undo**.
- **Manual steps under Needs you** in the thread details' **Choose what to show** menu (or right-click the details card) turns it off and back on, as does **Settings → General → Manual steps**. The Manual steps page in the sidebar rail and the command palette still list every step.
- On web and desktop.

## 2026-11-08 — Auto chooses models for each piece of work

- Auto lists usable Claude and Codex models so the coordinator can pick the best fit for each piece of work and review the result. Its own model and effort remain the choices in Settings.
- Agents can choose a scheduled task's model, restore its default, and update default, scheduled-task, delegated-task and Auto models, including on linked machines paired with full access.
- An explicit model and effort in an agent's new-thread request now stay as requested, even when copied from an Auto thread.

## 2026-11-08 — Eval check for worktree launches without a base branch

- The MCP tool-use eval now confirms today's `t3_thread_launch` fix: told to launch with `workspaceStrategy {type: "worktree"}` and no `baseRef`, GPT-6 Luna and GPT-6 Astra had their launch refused on every try before the fix and launched it on every try after. A refused launch no longer counts as a launch, and a launch now answers with the new thread the way T3 does, so an agent that checks its launch no longer starts it a second time.

## 2026-11-08 — Open a manual step's chat

- A **Manual steps** row now has **Open chat** when the chat that set the step Waiting recorded itself in the ThreadPage thread, as a `Chat: <link>` line in its description. It opens that chat; clicking the row still opens the step in ThreadPage. On web, desktop and mobile. The chat must be on a machine this app is connected to.

## 2026-11-08 — Needs you rows no longer overlap

- In the sidebar's **Needs you** box, the **Later** button you see on hover no longer covers "This thread" or the end of a long title. The row keeps room for it, so nothing moves when it appears.

## 2026-11-08 — Codex accounts connected with ChatGPT switch at their limits by themselves

- **Limits kept by ChatGPT** under **Usage → Limits** now has **Read limits** for each account connected with ChatGPT, on each machine that cannot read its limits yet. Sign in as the account once: T3.CodeShip keeps that Codex login only for reading the account's limits and using its reset credits, and leaves your Codex CLI and Codex Desktop logins alone. Running threads keep going while you sign in. Signing in as a different account is refused, and disconnecting the account removes the login.
- When such an account stops on its ChatGPT usage limit, the thread now says so with the ChatGPT recovery options, and a machine that reads the account's limits knows when it resets. **Switch accounts at usage limits** then moves the thread to an account with room, auto-resume can wait for the reset, and new threads skip an account that is out. Before, these stops looked like a dropped connection and you had to switch accounts by hand.
- On web, desktop and mobile.

## 2026-11-08 — Open at login

- **Settings → Maintenance & about → Open at login** starts T3.CodeShip when you sign in on macOS and Windows. On Windows the entry follows the app across updates that rename it: the installer and the app keep it on the current executable, and a startup entry left on an older executable name in the install folder, including one added by hand, is moved over instead of starting a deleted file. Uninstalling removes it.

## 2026-11-08 — Worktree launches without a base branch

- An agent that starts a new thread in a new worktree with `t3_thread_launch` no longer has to name a base branch. Without `baseRef` the worktree starts from the project's default branch, fetched first, as a scheduled task's does. Before, leaving it out failed with "Missing key at workspaceStrategy.baseRef".
- T3's tool schemas now say which fields a choice needs, such as `worktreePath` for an existing worktree or `everyMs` for an interval schedule, so agents no longer leave them out.

## 2026-11-08 — A chat that archives itself ends completed

- When an agent archives its own chat during its turn, for example as the last step of a scheduled run, the chat is now archived when the turn ends and the run counts as completed. Before, archiving stopped the agent mid-turn, so the run ended failed with "The provider event stream closed unexpectedly". As with settling, a failed turn or a message someone queued leaves the chat unarchived.
- An agent can no longer archive another chat while its turn is running, the same as web, desktop and mobile already refuse. It gets an error asking it to stop the turn first, instead of ending that turn as failed.

## 2026-11-08 — More agents hear a finished background task after their session ended

- When background work finishes after the Grok, OpenCode, Pi, Muse or ACP registry agent session that started it has ended, for example because the agent process exited or the server restarted, the agent now gets the finish notice as a message and carries on. Before, that turn finished empty and the agent never heard the work had finished. Claude got the same fix earlier today.

## 2026-11-08 — Add, edit and delete project actions on mobile

- **Settings → Projects → Actions** on mobile lists the selected project's actions. Add one, tap one to edit or delete it, or import one from the checkout's `t3.json`; web and desktop see the change. A connection that can't change settings, or a server too old to save actions, still shows the list and the editor, with the reason. Deleting an action also removes its shortcut unless another project still has that action.
- With no actions yet, the terminal menu in a thread on iPhone and iPad offers **Add action** and opens the editor.
- Mobile saves actions the same way web does, so a new action gets the same kind of id and edits from both never overwrite each other.
- Adding an action to a project with two checkouts on one machine now adds it to both, on web too. Before, the second failed with "Another action with this name was just added".

## 2026-11-08 — Git action results speak your language, and the next step stays clickable

- Commit, push, pull request and pull results, and the progress steps while an action runs ("Committing…", "Pushing…", "Generating PR content…"), now show in the app's language on web, desktop and mobile. Before, they always came from the server in English.
- On web and desktop, after a commit the next action, such as **Push & create PR**, is clickable right away. The result ("Committed abc1234" and its subject) shows on a line under it for 10 seconds instead of replacing the button.

## 2026-11-08 — Claude hears a finished background command after its session closed

- When a background command or task finishes after the Claude session that started it has closed, for example after a network outage, the agent now gets the finish notice as a message and carries on. Before, that turn failed with "Send a message to continue" and the chat waited for you.

## 2026-11-08 — Muse and Codex replay tests pass again

- The Muse replay tests no longer keep their own copy of the instructions T3.CodeShip gives agents. They build the current text when they run, so they pass again and keep passing when that wording changes.
- The Codex replay tests no longer check the app name T3.CodeShip reports to Codex, the same way they already skip its version, so a fixture recorded under another name passes. Nothing changes in the app.

## 2026-11-08 — Branches stay put while an agent works, on mobile and for every client

- On mobile, **Branches & worktrees** now keeps a thread's branch while its agent is working, like web and desktop: switching, creating a branch and creating a worktree are disabled, and the sheet says why. Before, a switch moved the files the agent was editing, and picking a branch checked out in another worktree stopped the turn.
- The server now refuses a branch switch, a new branch that is checked out right away, or a pull request checked out in place in any folder where a turn is running, whichever client, agent or tool asks. The refusal shows as an error saying branches can't change while the agent is working. A turn in a separate worktree, even one inside the project's folder, doesn't block the main checkout, and commits stay available.

## 2026-11-08 — The Android app starts again

- The Android app crashed on launch with "undefined cannot be used as a constructor" since the language setting arrived, because Android's JavaScript engine has no plural-rules or locale API. The app now picks plural forms itself, so Ukrainian counts such as 1 файл, 3 файли and 5 файлів work there too.
- With **Language** on **System**, an Android phone set to Ukrainian now shows Ukrainian. Before, the phone's language was never recognised.

## 2026-11-08 — Project action saves no longer undo each other

- Adding, editing or deleting a project action now changes only that action, on the list the machine holds at that moment. Importing two actions from t3.json in quick succession, or editing actions from two devices at once, keeps every change. Before, the later save could drop the earlier one, and saving or resetting a project's actions could revert another of its settings changed elsewhere meanwhile. If another device adds an action with the same name first, you're asked to save again.
- A machine on an older server version asks you to update it before its actions can be changed.

## 2026-11-08 — A reply keeps its code blocks, selection and videos when it finishes

- When a reply finishes streaming, everything below its first paragraph now stays as it was: a code block's **Wrap lines** choice, text you selected, a playing video and a Mermaid diagram no longer reset or jump. A Markdown file preview now redraws only the part of the file that changed.
- Headings with the same name in a streaming reply now get different link targets, so its contents links jump to the right heading while it streams.
- An unclosed inline HTML tag such as `<b>` now formats the following paragraphs the same while a reply streams as after it finishes.

## 2026-11-08 — Updates wait for background work chats are waiting on

- An update no longer stops a long background command, task or subagent that a chat is waiting on, such as a test run or a CI replay. The update waits until that work finishes, then restarts, so the chat still gets the result. **Safe update** lists the work it waits for and offers **Update now** to restart right away. While it waits, the update button says how many tasks it is waiting for, and you can update now or stop waiting.
- Updating a server on another machine, including **Update everything** and from the mobile app, waits the same way for that machine's background work and shows it as **Waiting for background work**.
- The note a chat gets after a restart now also wakes it for a background command it said it was waiting on while that command's step still showed as running.

## 2026-11-08 — A git action no longer overwrites a branch the thread moved to

- When a git action creates a feature branch, the thread now switches to it only if its branch hasn't changed while the action ran, for example because another device or a finished agent turn moved it. The newer branch is kept. On mobile, the action still reports success in that case instead of "Git action failed". On web, desktop and mobile.

## 2026-11-08 — A finished background command no longer ends in an empty turn

- In an **Auto** chat whose account has run out of usage, the turn a finished background command starts now stays on the account that ran the command. Before, it moved to another account, ended within seconds without a reply, and left the chat idle as if the work were done. Now it either replies, or reaches the usage limit and the chat moves to the next account, as **Switch accounts at usage limits** does for any turn.
- If a Claude chat's follow-up turn still cannot reach the session that received the notice, for example after that session restarted, the turn now fails with a message saying so instead of showing as completed with no output.

## 2026-11-08 — Codex shows signed out as soon as ChatGPT revokes its connection

- When ChatGPT revokes the connection of a Codex account you connected with ChatGPT, T3.CodeShip now renews it once on the next model check or session start. If ChatGPT refuses the renewal, the account shows as signed out right away, and new chats, generated titles and branch names, and MCP lists say **Your ChatGPT connection was revoked. Sign in again.** Before, the account stayed signed in and everything failed with "Check your connection and retry" until the server restarted.
- If the renewal works, the request is retried once and nothing else changes.

## 2026-11-08 — Server browsers keep your profiles after a restart

- A server browser now remembers the browser profiles your apps reported and the recording frame rate you chose, after it restarts. Agents on an always-on server can open a tab in a custom profile, such as one signed in to a second ChatGPT account, before any app connects again. Before, they got "No browser profile is named …" until you opened an app on that environment.
- A signed-in profile stays available to agents when another device with different profiles connects. Removing a profile in an app's settings still removes it.
- When two devices each have a profile with the same name, an agent that opens it by name gets the one that holds a sign-in on that server. If both do, it is told both ids and asked to pick one.

## 2026-11-08 — Git, branch, markdown and project action fixes, and a tidier phone layout

- **Git actions** follow the same rules on web, desktop and mobile. A branch that is behind offers **Pull** first and in the menu, a clean default branch only pushes (it no longer commits changes an agent made meanwhile), and the feature-branch option appears only for actions that commit. Each disabled menu item says why, in the item itself. **Publish repository** can't be closed while it publishes, and names the provider it used. Commit file checkboxes are labelled for screen readers and easier to hit on touch.
- **Branch picker**: a refs list that fails to load says why, with **Try again**, instead of staying greyed out; an offline machine says so. Typing a branch name keeps the list and no longer offers to create a branch that exists. Branches can't change while the agent is working. **Run on** marks offline machines, and a draft in a previous worktree can go back to **Current checkout** in one step.
- **Chat replies**: long replies with HTML or regex code stream as smoothly as others. **Copy code** leaves out the trailing newline, so a pasted command doesn't run on its own. Failed copies and links that can't open now say so, and code shows as plain text while its colours load.
- **Project actions**: **Edit action** is its own menu entry, so it works on touch and keyboard. Shortcuts that clash with another command, or have no modifier key, are refused. The editor can't be closed mid-save, keeps your edits on an outside click, refuses duplicate names, and says which action an automatic run setting replaces. Without terminal access, **Run** is disabled with the reason.
- **Mobile**: a failed **Stop** or **Merge back** now says so. Git errors stay until you close them and show their full text, and git actions on a new-thread draft show progress. Thread rows read their status, time, project and PR to VoiceOver and TalkBack, with actions for settle, snooze and delete, and **Undo** waits while a screen reader is on. **Archived** stays reachable when no threads are left, first sync shows loading and **Retry** instead of "No threads yet", and filtered lists offer **Show all threads**. On Android the Undo notice no longer covers the New thread button.

## 2026-11-08 — Claude MCP sign-in no longer hangs after the browser returns

- Signing in to an MCP server for a Claude provider on another machine now finishes once you approve in the browser. Before, Claude saved the sign-in but the dialog stayed on "Waiting for approval…" for up to five minutes, and trying again showed "No active OAuth flow for server". The same fix applies when you paste the redirect address yourself.

## 2026-11-08 — Account switching moves Claude turns held at a usage limit

- With **Switch accounts at usage limits** on, a Claude turn that Claude holds open until its usage limit resets now continues on another account of the same provider that has usage left, instead of waiting for the reset. A reset less than five minutes away is still waited out, and with switching off or no account with room the turn keeps waiting as before.
- The account the turn was held on is skipped until its reset, also after the turn moves or you stop it, and a stopped held turn now says "Usage limit reached" with the reset time.

## 2026-11-08 — Updates come from GigaZoro/CodeShip again

- Desktop apps, `t3 update` and a server's update button get new versions from [GigaZoro/CodeShip](https://github.com/GigaZoro/CodeShip/releases) again. The repository stays public, so the separate releases repository is no longer needed. Your app moves back with this update; nothing to do.
- To install T3.CodeShip on a Linux server, use the `install.sh` attached to each release in GigaZoro/CodeShip.

## 2026-11-08 — Codex accounts connected with ChatGPT show their limits

- A Codex account you connected with ChatGPT now gets a limits bar on **Usage → Limits**, with its reset credits and **Use reset**, when a connected machine has a Codex CLI login for the same account. ChatGPT shares the limits only with the CLI login, and both spend the same allowance. If that CLI login is signed out, **Limits** now says so instead of a bare JSON-RPC error. Before, such an account only linked to ChatGPT, and its bar could be another machine's reading from hours ago.
- An account whose limits show in a bar is no longer also listed under **Limits kept by ChatGPT**, and that list now says how to get the remaining accounts' limits here. On web, desktop and mobile.

## 2026-11-08 — Agents learn early when a host's browser can't start

- On a Linux host that lacks the browser's libraries, blocks its sandbox, or runs T3.CodeShip as root, agents now see why when they first check the browser, with the command that fixes it. Before, they only found out when a tab failed to open, sometimes long after.
- At startup, the server now warns about missing libraries and a root server too, not only a blocked sandbox.
- The remote browser guide now explains why Google and Cloudflare-protected logins such as OpenAI's refuse a server's browser, and where to sign in instead.

## 2026-11-08 — Manual steps: every step only you can do, from all machines

- A new **Manual steps** list shows every step only you can do, from the pending lists agents keep for each machine in ThreadPage (**Work → Agent Maintenance → Machine inbox**): sign-ins, installs that need your password, and money decisions, which come first and are marked **Money**. Steps are grouped by machine and say how long ago they were last updated. Clicking one opens its ThreadPage thread, whose newest note says what to do.
- It sits under Needs you in a chat's details column, in the thread list on narrow windows and on mobile, and on its own page from the sidebar rail or **Manual steps** in the command palette. It refreshes when it opens, every 5 minutes, and from its refresh button. It never sends a notification or adds to the Needs you badge.
- To fill it, save a ThreadPage token in **Settings → Threads → ThreadPage** on one machine; every app connected to that machine then shows the list. The token stays on that machine's server and is never sent to apps.

## 2026-11-08 — Project order on every device

- A project order you set by moving folders on web or desktop is now saved on your machines instead of in one browser, so every device whose **Project order** is **Manual** shows the same order. An order saved only in a browser before this update isn't carried over; move a folder once to save it again.
- Mobile gets **Settings → General → Project order**. Choose **Manual** to see the order you set on web or desktop. Pinned projects now get the top folders on mobile too, and archived ones the last.
- Dragging a project folder near the top or bottom of the sidebar scrolls the list, and the drop line follows the rows when you scroll with the mouse wheel mid-drag.
- The project picker on a new draft follows the manual order too.

## 2026-11-08 — Panel tabs no longer slide under the top-right buttons

- With the right panel open on a wide window, its tabs and scroll arrows no longer run underneath the **Terminal**, **Panel** and maximize buttons. The tab strip now ends before those buttons at any width and language. On web and desktop.
- On desktop, the whole of those buttons is clickable again with the panel open. Before, clicking their left part could drag the window instead.

## 2026-11-08 — Chats that settle themselves stay settled

- When an agent settles its own chat at the end of its turn, the chat now settles even if a delegated task's result or a finished background command starts one more turn right as the first ends. The settle waits for that turn instead of being dropped. A message you send in the meantime still keeps the chat active.
- Cancelling a delegated task with `task_cancel` no longer wakes the agent later with an "interrupted" notice for a follow-up that was running in that task's chat. Before, that notice could reopen a chat the agent had already settled.

## 2026-11-08 — MCP sign-in finishes on its own for servers on another machine

- In the desktop app, **Sign in** on an MCP server of a Claude or Codex provider running on another machine now finishes without copying anything. The app catches the browser's return to `localhost` on your computer and hands it to the provider, instead of leaving the browser on "can't connect to server". Pasting the address stays as the fallback, and is still how it works from a web browser, or when the sign-in port is busy on your computer.

## 2026-11-08 — Importing conversations says what it brought in

- Turning on **Import conversations** for Claude Code and Codex now says how many conversations came in once the import finishes, such as "Imported 39 conversations · find them under Settled", instead of looking like nothing happened. Imported threads start settled, so on web and desktop **Show** opens the most recently active one and expands **Settled**. On mobile the same message appears as an alert.
- An import that finds nothing new says "No new conversations to import", and one that fails says so instead.

## 2026-11-08 — Reset covers the provider health check interval

- **Reset page** on **Settings → Providers** now restores the **Health check interval** too. It resets only that interval and keeps the rest of your Background activity policy.
- On **Settings → Source control**, the **Git fetch interval** reset and **Reset page** no longer offer to reset the interval when it already matches your Background activity profile, such as Battery saver. Before, the reset changed nothing and stayed on offer.

## 2026-11-08 — Thread shortcuts stay out of confirmation dialogs

- The archive and snooze shortcuts (⌥⌘E and ⌥⌘Z by default) no longer act on the thread behind a confirmation dialog, such as **Edit from here?**. Before, pressing them there archived the thread or opened the snooze list while the dialog was still open. On web and desktop.
- A two-finger swipe inside a confirmation dialog no longer goes back or forward a page on desktop.

## 2026-11-08 — A ship skill for T3.CodeShip contributors

- Agents working in a T3.CodeShip checkout get a `ship` skill: `/ship` or "ship it" commits the work, adds the release note, runs the pre-push checks, lands it on `main` without a PR, then deletes the branch and its worktree. Nothing changes in the app.

## 2026-11-08 — Updates come from a public releases repository

- Desktop apps, `t3 update` and a server's update button now get new versions from the public [GigaZoro/codeship-releases](https://github.com/GigaZoro/codeship-releases) repository. Your app moves there with this update; nothing to do.
- On mobile, **Check for updates** in an environment's settings looks for that server's own releases. Before, it checked upstream T3 Code's releases and never offered a T3.CodeShip update.
- To install T3.CodeShip on a Linux server, use the `install.sh` attached to each release (see the releases repository's README).

## 2026-11-08 — No Keychain prompt after desktop updates

- The Mac app no longer asks for "t3code Safe Storage" in your Keychain each time it starts after an update. T3.CodeShip's self-signed releases, which have no Apple Team ID, keep your saved connections in a file only your account can read, like the T3 account sign-in already was. The first start after this update asks one last time to move them out of the Keychain.

## 2026-11-07 — Claude asks for Anthropic's updated terms at sign-in

- When a Claude account hasn't reviewed Anthropic's updated Consumer Terms, Claude won't start for it. **Settings → Providers & models** now says so for that account instead of "Claude Agent CLI failed while checking account status", and a chat on it says the same instead of "Claude Code exited with code 1".
- Signing in to a Claude account, when you add it or select **Sign in** for it, now opens Claude in the sign-in terminal if the account still has the terms to review. Answer Claude's prompt there, then type `/exit`. The answer belongs to the account, so every machine signed in to it works again.

## 2026-11-07 — New scheduled tasks show in the Scheduled section

- The scheduled task place that adds a row to the **Scheduled** section of the thread list is now called **Scheduled section** instead of **Pinned**, in **Show in**, **Show all in** and **Settings → General → Show new scheduled tasks in**. It was easy to mistake for the pinned threads section. On web, desktop and mobile.
- New scheduled tasks go to the Scheduled section by default instead of showing as regular chats. Tasks you already have stay where they are. To keep new ones as regular chats, choose **Regular chat** in **Settings → General → Show new scheduled tasks in**.

## 2026-11-07 — Needs you keeps to what only you can act on

- Needs you lists a failed or usage-limited run only in a thread you started. Runs that failed in threads an agent started, scheduled task runs included, are left to agents to recover: they still show Failed in the thread list, but no longer wait in Needs you or count in its badges. On web, desktop and mobile.

## 2026-11-07 — Money questions reach Needs you

- Agents ask you only about money: spending it, real funds, or money being lost now. Everything else they decide themselves and say what they chose.
- Such a question stays open after the agent's turn ends, also in a scheduled task's run, so the thread shows under **Needs you** instead of only saying "Needs you" in its reply. Answer in the thread or from the Needs you box.
- A question that offers choices can be answered with one tap in the Needs you box on web and desktop, and in the Needs you rows on mobile. Your answer goes to the agent as your next message, and it carries on from there.

## 2026-11-07 — Clearer subscription limits

- **Usage → Limits** says which machine isn't connected when a provider's limits come from its last reading, such as "Zoro-PC not connected · read 6h ago", instead of a bare "Checked 6h ago". The account's details say so too, and its **Use reset** waits until the machine is back.
- Each window card shows when it resets ("Resets in 3d 11h" and the time) and whether you are ahead of or under pace, in words. Banked reset credits get their own row under the cards, with **Use reset** right there instead of only in the account popover.
- Codex accounts you connect with ChatGPT are listed under Codex in **Limits kept by ChatGPT**, once per account with every machine it is signed in on, instead of in a separate card at the bottom. Their limits still show only in ChatGPT. On web, desktop and mobile.

## 2026-11-07 — Agents can read and use the terminal panel

- Agents can read the recent output of their thread's terminals, such as a dev server you started in the terminal panel, instead of asking you to paste it.
- **Agent terminal access** in **Settings → Browser & devices** sets what agents may do: **No access**, **Read output** (the default) or **Read and run commands**. With the last, agents in Full access threads can type into the thread's terminal, such as to restart your dev server, and get back what it printed. You can set it for one project, and changes apply to running agents right away.
- After T3.CodeShip restarts, agents can read a terminal's saved output before you reopen the terminal panel.
- Agents won't type into a terminal you're using or where you left a command unsent, and a terminal an agent typed into last shows "· agent" after its name, also when it's the only terminal.

## 2026-11-07 — Answer from the Needs you box

- The **Needs you** box at the bottom of the chat always shows what waits on you, in compact rows that say what each thread asks. The header button and the option to move the box into the thread list are gone.
- Approve or decline an approval, or settle a failed run, without leaving the thread you're in. On mobile, Needs you rows offer allow and decline for an approval right in the thread list.
- **Later** puts a thread off until it asks something new, from the box, the thread's menu, or a long-press on mobile, with **Undo** right after. It is saved with the thread, so every device agrees: put-off threads sit under **Later** below the ones that need you now, stop counting in the Threads icon, dock and app-icon badges, and **Next thread that needs you** skips them. The thread you have open is marked **This thread**.
- The Needs you count on the Threads icon is amber, like the rest of Needs you, instead of red.

## 2026-11-07 — Agents more often hand you a runnable command

- When an agent stops because you need to run something, such as signing in, it now ends its reply with the command in a code block more often, so **Run in terminal** can run it.

## 2026-11-07 — Commands to run come as code blocks

- When an agent needs you to run a command, such as signing in with `gh auth login`, it gives the command in its own code block, so you can run it with **Run in terminal** on web and desktop instead of copying it.
- On mobile, tap a one-line shell code block in a finished reply to run it in the thread's terminal. The app shows the command and asks first.

## 2026-11-07 — Threads resume after a lost connection

- A thread whose turn stopped because the internet dropped now resumes on its own once the connection is back, on every machine and with every agent. It waits while the machine is offline instead of failing again, and gives up after three quick failures in a row. Turn it off with Retry threads after network errors in Settings → Maintenance & about, on web, desktop and mobile.
- A new thread whose worktree could not be set up because Git could not reach the remote now sets it up again once the connection is back, and then sends your message.
- Turns that could not reach the provider (DNS, refused or dropped connections, no route) now show as connection errors instead of provider errors, for Claude, OpenCode, Cursor, Grok, Antigravity, Pi, Muse and other ACP agents. **Resume** in the composer works on them.

## 2026-11-07 — One-machine tasks finish even when the first machine doesn't

- A one-machine scheduled task no longer gets lost when the machine running it fails partway. The next machine in the project's order keeps checking while that run is still going, and runs the task itself if the run fails or the machine stops answering (for example, it went to sleep or shut down), until the next run is due.
- A one-machine run that you or an agent stop stays stopped: the next machine doesn't start it again.

## 2026-11-07 — The fork's server runs on Linux servers

- Each release now includes the Linux x64 server (`t3`) and a `SHA256SUMS` file. Install it on a Linux server with `curl -fsSL https://raw.githubusercontent.com/GigaZoro/CodeShip/main/scripts/install.sh | T3CODE_RELEASE_REPOSITORY=GigaZoro/CodeShip sh`, then `t3 service install`.
- `t3 update`, a server's update button and adding a machine over SSH from the desktop app now install this fork's server instead of upstream T3 Code's.
- `install.sh` accepts `T3CODE_RELEASE_REPOSITORY` to install from another repository's releases.

## 2026-11-07 — Scheduled tasks show where they run

- Each scheduled task shows its machine and project, with their icons, so you can tell them apart without the machine headings.
- Scheduled tasks lists the tasks of machines your computer links to under **Linked machines**, even while one is offline. Each shows the tasks it last reported, whether it's online or when it was last seen, and **Add environment** when the app isn't connected to it. Your computer checks them every 5 minutes and when you open the page.

## 2026-11-07 — Needs you button only when something waits

- The **Needs you** button in the chat header shows only while a thread needs you.

## 2026-11-07 — One "Needs you" everywhere

- Needs you also lists runs that failed or hit a usage limit, the same ones that notify you. Retrying, settling or snoozing such a thread takes it off the list, and you can settle it right from the list.
- Needs you puts the longest wait first and shows how long each thread has waited, on web, desktop and mobile.
- Press Mod+Shift+U, or choose Next thread that needs you in the command palette, to step through the threads that need you. On mobile, a "N more need you" button above the composer does the same, and the iPad command palette has it too.
- The desktop dock and Windows taskbar badge, the Threads icon in the side rail and the mobile app icon now count the threads that need you. The badge no longer clears when you switch to the window.
- Thread statuses use the same words on every surface: the thread status pill says Starting instead of Connecting and Done instead of Completed, screen readers say "Approval needed" and "Input needed" as notifications do, and a pinned scheduled task says Limited or Request like its thread.
- Your phone no longer alerts when a snoozed thread finishes. A failure or a request for approval or input still does.

## 2026-11-07 — Settings, scheduled tasks, archive, usage and MCP servers

- Reset page now resets a setting that only another machine changed. The confirmation names the machines it writes to, and an Undo puts every machine's values back.
- **Settings → Machines & access** lists the settings that differ between your connected machines, with **Use everywhere** to copy one machine's value to the rest.
- Settings search finds Scheduled tasks, MCP servers, Plugins, Skills and Usage, and the differences between machines.
- **Show new scheduled tasks in** now applies to every machine.
- Scheduled tasks:
  - A task on several machines is listed once, with a line per machine and one run history across them.
  - Deleting a shared task says it deletes it on every machine, and names them.
  - **Last run** opens its thread, and the next run shows its time as well as how soon it is.
  - Sync warnings show under the row instead of only in a tooltip, and the editor names the machine instead of saying "This machine".
  - Tasks can be duplicated, and on web or desktop moved to another machine.
  - The Scheduled tasks rail item shows a red dot while a task's latest run failed.
- Archived threads:
  - Open an archived thread to read it before you unarchive it.
  - Search the archive.
  - Delete a thread from its row.
  - The archive loads 50 threads at a time instead of every archived thread from every machine at once.
- Usage → Limits says when each provider's limits were last checked, and whether switching accounts at usage limits is on and which account a limited thread continues on, with a link to the setting.
- The Projects page folds archived projects into their own **Archived** group, with **Archive project** and **Unarchive** in the menu.
- MCP servers:
  - Turn a Claude or Codex server off and on without removing it.
  - Edit its address, command or keys; stored keys are never sent to the app.
  - Compare the list with your other machines.
  - Remove now says it deletes the stored keys and offers **Turn off instead**.
  - Agents can manage these servers too.

## 2026-11-07 — Controlling a running agent

- Stop and send is a third Follow-up behavior next to Steer and Queue, on web, desktop and mobile. It stops the current turn and sends your message instead, on agents that can restart a turn such as Codex, OpenCode and Cursor; others steer.
- While the agent works, the arrow next to the send button picks Steer now, Queue or Stop and send for one message. On mobile, long-press the send button.
- A Stop and send that arrives just as the turn finishes starts a new turn with your message instead of failing, including one sent by an agent.
- The Stop button stays next to Send while you type a correction, on web, desktop and mobile. It has a shortcut, Cmd+. on macOS or Ctrl+. elsewhere, and one name, Stop agent.
- Approvals answer from the keyboard: Cmd+Option+Y approves, adding Shift always allows, and Cmd+Option+X declines (Ctrl+Alt on Windows and Linux). Change them in Settings → Keybindings.
- Scroll to end says when an approval or a question is waiting below.
- Removing a queued message offers Undo, which queues it again.
- On web and desktop, Retry no longer refuses when the message box has a draft. The draft moves to the stash, and the notice opens it.
- An approval whose agent process has ended offers Stop agent, on web and mobile, including approvals from child threads.
- The Edit from here and Retry dialogs explain in plain words what happens to the chat and your files.
- On mobile, the Steer option no longer says it interrupts the agent.

## 2026-11-07 — Offline machines shown honestly

- Threads on a machine you cannot reach show their last known status, dimmed, for example "Offline · Working", without a running timer. Hover one to see when the machine was last seen; Settle and Snooze wait until it is back.
- Machine folders say Reconnecting, Offline or Can't connect, with when the machine was last seen, and their right-click menu has Reconnect.
- Each machine gets its own colour and initial in thread rows, folders and the machine list, so two PCs with the same name look different. This also applies on mobile.
- With more than one machine, the bottom of the sidebar lists them. Click it for each machine's connection, last seen time, working and needs-you counts, tightest usage limit, and Reconnect.
- On web and desktop, a text message to a thread whose machine is offline now waits and sends when the machine is back, instead of being refused. Edit or Cancel waiting messages above the composer.
- Notifications name the project and the machine when you have more than one of each.
- On mobile, the title at the top names a machine you cannot reach even while another is connected, and pulling down on the thread list reconnects it.

## 2026-11-07 — Mobile app fixes

- Settings → Notifications on the phone has switches for which alerts reach it: approval requests, questions, finished tasks and failed tasks.
- Turning off Live Activities or Live Updates on the phone works without a T3 Connect sign-in or a connection, and the current one disappears right away.
- The approval card has a plain title, such as Command approval, and shows the command in monospace. A long command folds to six lines with Show more.
- In the Tasks tab, tapping a task opens its last run; Edit, Run history and Open last run are in its menu. Run now confirms the task started and offers to open the run.
- The composer's attachment menu has Take Photo next to the photo library.
- The app's Home Screen quick actions include Needs you, which opens the chat list on the Chats tab. iOS now offers New task and Needs you as quick actions too.
- On Android, the buttons on agent notifications say Open, since they open the thread. Tapping a stack of alerts opens the chat list instead of only the newest thread. Notification text follows the language chosen in the app, including Ukrainian.

## 2026-11-07 — Needs you joins the Details column

- On web and desktop, Needs you now sits at the bottom of the thread's Details column, inside the chat, instead of in its own strip at the edge of the window.
- Needs you stays beside the chat while the right panel is open, as long as the chat has room for the Details column. Otherwise, and on pages other than a thread, it appears in the thread list.

## 2026-11-07 — Desktop tray, File menu and window titles

- On Windows, closing the window keeps T3.CodeShip running in the notification area, so agents and scheduled tasks keep working. Click the tray icon or open the app again to bring the window back, and quit from the icon's menu or File → Exit. Turn this off in Settings → Keybindings → Keep running in the tray.
- The desktop File menu has New Thread and Command Palette.
- The window title, and the browser tab on the web, name the open thread and its project, so the taskbar and window switchers show which thread is which.
- Opening the desktop app again while it runs now always shows a window, opening a new one if none is left.

## 2026-11-07 — Timeline and diff review

- Expanded tool calls have Copy command, Copy output, Run in terminal and Add output to message buttons.
- Coming back to a thread shows a "New since your last visit" line where the work you have not seen begins. It follows the server's visit mark, so it works on every device, on web, desktop and mobile.
- Older turns load as you scroll toward the top of a long thread, without clicking Load earlier turns.
- Press Cmd+Option+Up and Cmd+Option+Down (Ctrl+Alt on Windows and Linux) to jump between your own prompts. They are also in the command palette.
- The Diff panel's Turn menu shows each turn's prompt and time instead of only "Turn N".
- Mark files as viewed in the Diff panel, the same way as in pull requests. A file that changes after you mark it shows as Changed. Press [ and ] to move between files.
- On mobile, Retry under the last reply and Edit from here under your messages rewind the conversation like they do on web.
- Threads with a Retry button no longer redraw every message when you open a fold or a new event arrives.

## 2026-11-06 — Interface fixes

- Snoozed threads no longer notify you when a run finishes. A question, an approval or a failure still wakes them as before.
- Select several threads in the sidebar to archive them together, next to Delete in the right-click menu.
- Undo for settle, snooze, archive and unpin shows as a notice while the sidebar is collapsed.
- Settling or snoozing the open thread moves to the next thread that is not still working, when there is one.
- The thread hover card shows the actual error instead of "Error occurred".
- The pairing page accepts a full pairing link as well as the token.
- Error messages use a darker red that is easier to read.
- The sidebar no longer redraws itself every time you press Shift or Cmd while typing.
- On macOS, Help → Check for Updates is gone, since the app menu already has it. Help → Keybindings opens the shortcuts page.
- In Ukrainian, a thread's waiting status, usage token types and the theme editor's input field each get their own correct word, the Windows taskbar badge is translated, and scheduled task countdowns no longer mix in English. In English, that thread status now reads Question.

## 2026-11-06 — MCP sign-ins on Windows

- On Windows, an added Claude account no longer hides an MCP server from your other accounts after its own sign-in fails. Signing one account in to a server such as ThreadPage now shows the server as connected on that account.

## 2026-11-06 — Scheduled task run history and catch-up

- Each scheduled task has a Run history in its menu on the Scheduled tasks page and in the sidebar. It lists every time the task fired, including runs that failed before a thread started and times that were missed or skipped, with the reason.
- A daily task whose time passed while the computer was off or asleep now runs once when it is back, unless the next run comes sooner. Turn this off or on per task with Catch up a missed run, on web, desktop and mobile.
- With Switch accounts at usage limits on, a scheduled task whose account is out of usage starts on another account of the same provider.
- A one-machine shared task that another machine already ran now keeps its usual local time for its next run.

## 2026-11-06 — Steadier agent browser sessions

- One slow browser step in a chat no longer cuts off the agent browser for every other chat on the machine.
- A browser call made while the agent browser reconnects now waits for it instead of failing.
- Waiting for a page condition stops on time even when the page is busy, and stops at once if the tab or browser closed.
- Agents no longer see occasional connection resets when they call T3.CodeShip tools after a short pause.

## 2026-11-06 — Second Codex accounts start reliably

- Fixed a second Codex account failing to start a session when its folder held its own `secrets` folder or SQLite log files. Each account keeps its own Codex secrets, and a file that would block sharing is renamed with a `.t3-backup-` suffix instead of stopping the launch.

## 2026-11-06 — Agents see usage limits before they delegate

- Agents now see which accounts hit a usage limit, and when each resets, before they start work on another thread.
- When an agent starts a thread on a limited account, it fails right away with the reset time instead of creating a thread that stops on the limit. Auto starts on an account with usage left when Switch accounts at usage limits is on.

## 2026-11-06 — Agents hand off attachments

- When an agent starts a new thread or messages another one, it can pass along the screenshots and files already in its conversation, including ones from the thread that delegated to it. The new thread gets its own copy.

## 2026-11-06 — Desktop language update

- Fixed desktop startup getting stuck while loading language preferences, allowing the English and Ukrainian interface update to ship.

## 2026-11-05 — Choose your language

- T3.CodeShip is now available in Ukrainian as well as English. Choose it in Settings → General → Language on web and desktop, or Settings → Appearance → Language on mobile.
- System default follows your browser, computer or phone language and falls back to English.
- Dates, times and counts follow the language you choose. Agent replies, your messages and names from your projects stay as they are.

## 2026-11-05 — Needs you steps aside for the panel

- Pinned scheduled tasks always appear in the Scheduled section at the top of the thread list.
- Show or hide the Needs you box on the right with the new Needs you button at the top of a thread, or move it into the thread list from the box itself.
- Opening the right panel moves Needs you into the thread list, so the panel reaches the edge of the window.
- Long thread titles now stop before the buttons at the top of the window.

## 2026-11-05 — Choose where scheduled tasks show

- Each scheduled task has a Show in choice: None, Regular chat or Pinned. Change it from the task's menu, its row, or the thread's Automations card.
- Show all in on the Scheduled tasks page moves every task listed there at once.
- Settings → General → Show new scheduled tasks in replaces Automatically pin scheduled tasks.
- Scheduled task rows name their machine when more than one is connected, and show when a task last ran if it has no next run.
- Agents can choose where a task they schedule shows.

## 2026-11-05 — Reorder pinned tasks

- Drag a pinned scheduled task in the sidebar to change its place, or right-click it and choose Move up or Move down.
- Every device connected to the environment shows the same order, and a newly pinned task goes to the bottom.

## 2026-11-05 — Release notes in the app

- Open Release notes beside Details at the top of the window to see what changed.
- Notes stay available offline and describe the version of T3.CodeShip you are using.
- Every shipment to main now includes a dated summary of its changes, with the newest notes first.
