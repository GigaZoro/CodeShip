# CodeShip releases

See [03 · release](03_release.md) for the shared architecture and procedures.

## Releasing from a fork

`release.yml` only runs in `pingdotgg/t3code`. A fork ships its own installers with
`.github/workflows/release-fork.yml` on every push to `main`, or by hand from `main` to set a
version (**Actions → Release (fork) → Run workflow**). It packages Windows x64 (NSIS) through the
same `release-desktop.yml` on GitHub-hosted runners. A Linux x64 job also runs: the Windows app
embeds its CLI archive as the WSL runtime, and the release publishes that archive with `SHA256SUMS`
and `install.sh` for Linux servers. Its Linux installers are not published.

The macOS arm64 app (DMG and the zip updates use) comes from `release-fork-macos.yml` (**Release
(fork) macOS**), which the release starts once it is published, because GitHub can run short of
hosted macOS runners for hours and Windows and Linux do not need one. Until it attaches the app and
its `latest-mac.yml`, the release serves the previous release's `latest-mac.yml` with its file
links pointing back at that release, so Macs stay on the build they have instead of failing their
update check. Only one release's macOS app builds at a time; a newer release's waiting run replaces
an older one's.

The release is marked latest in the fork's own repository, with the updater manifests, so
desktop apps built by that workflow offer each new release through the update button. The server,
web and desktop bundles read the same repository at build time (`T3CODE_DESKTOP_UPDATE_REPOSITORY`,
else `GITHUB_REPOSITORY`), so `t3 update`, a server's update button and Desktop-managed SSH install
the fork's CLI, not upstream's. The server also reports it to clients (`releaseRepository` in its
environment descriptor), and the mobile app checks a server's updates there. Updates are read
without credentials, so the repository must stay public. To install a Linux server:

```bash
curl -fsSL https://github.com/GigaZoro/CodeShip/releases/latest/download/install.sh \
  | T3CODE_RELEASE_REPOSITORY=GigaZoro/CodeShip sh
t3 service install
```

Builds use the public T3 Connect identifiers in `.env.example`. Releases also fail for reasons
outside the build: a job waiting for a GitHub-hosted runner is cancelled after about 15 minutes
without one, and GitHub outages make downloads such as Electron's time out for hours.
The release workflow repeats each request it sends to GitHub itself for about two minutes. When
publishing fails, the same job tries once more after two minutes and completes the draft that the
first try left for the tag. A release that is already published is complete, so no try or rerun
publishes it again. If GitHub refuses to start the macOS build, the release still succeeds and the
schedule of `release-fork-retry.yml` starts the build.
`release-fork-retry.yml` retries a failed release while its commit remains the head of `main`.
Jobs that never got a runner can retry immediately, up to 24 attempts. Other failures get two
immediate retries followed by the half-hourly schedule. The schedule also starts a missing release.

GitHub keeps no queue for its hosted macOS runners: it looks for one a few times, then cancels the
job after about 15 minutes. Each runner image is a pool of its own, and one can be empty while another
has a free Mac. **Release (fork) macOS** therefore starts one **Release (fork) macOS build** run per
ARM64 image (`macos-26`, `macos-15` and `xcode-27`), keeps the first that gets a Mac and cancels the
others. An image without a free Mac is asked again at once, for up to three hours and only while the
release is the latest. The builds are separate runs because GitHub fails a whole run when one of its
jobs gets no runner. When every pool stays empty, the release run fails and names the images: more
attempts cannot make GitHub provide a Mac.

GitHub allows `GITHUB_TOKEN` 1,000 requests an hour for all workflows of the repository together, so a
step that waits must ask rarely. The release run and its three builds take at most about half of them
while they wait for a Mac, and the steps that wait for a Mac or for `Sign` ask again when GitHub
refuses a request for the quota. Any other step of these runs fails at such a refusal, and the
half-hourly schedule continues the release.

A build run takes its input from the published release, never from whoever starts it, and checks that
it runs on that release's tag. `Sign` runs no packaged code and uses a hosted Intel image, so the
ARM64 job keeps its runner for the launch check: a Linux job watches for the staged app, the isolated
signer signs it, and the ARM64 job downloads the signed DMG and launches it. Signing secrets stay
isolated from build scripts and packaged code. The app is attached only after a successful launch.
Only one build of a round reaches `Sign`, so the first signing request for a new app always goes to
`macos-26-intel`, the Intel image that rarely lacks a Mac. A round that starts at `Sign`, with an app
that is already built, asks `macos-15-intel` as well. When `Sign` got no Mac, the same run starts that
round only while the release is the latest and its three hours last. A later run of the release can
start with it.

Every new build starts from the furthest stage an earlier build of the same tag finished: `Sign` from
`desktop-stage-mac-arm64`, `Verify` from `desktop-mac-arm64`, and otherwise the publisher's JS bundle.
An app that failed its launch check is signed again, and one that failed to sign is built again. An app
that launched but was not attached needs no Mac.

A failed **Release (fork) macOS** run starts its own replacement, up to three runs and attempts for a
release. The half-hourly schedule of `release-fork-retry.yml` continues up to 24. Its macOS job fails
after three consecutive macOS releases failed, with a link to each run and the error it reported.
Retries of the same version count once, and a successful release ends the streak.
To repair a release by hand, run **Release (fork) macOS** from the published tag and enter its
version. For a release that is no longer the latest it asks every image once.

Main also prepares the macOS Codex metadata package in a separate workflow. A release tag can reuse the verified archive from main when its native build recipe matches. The archive's cache key names the target and recipe, not the runner image, so a build that falls back to the other hosted image reuses it instead of waiting for a second macOS runner. A cold cache can build the tag’s own recipe. Windows and Linux publication run independently of the Mac runner. When GitHub has no Mac for this workflow, `release-fork-retry.yml` restarts it as soon as it ends, for up to 24 attempts while its commit is main's head, so that a missing runner does not leave main's checks red. The half-hourly schedule does not restart it. A test requires every workflow that a push starts and that names a hosted Mac to be on that watch list.

- **One-time setup.** Forks start with Actions disabled; enable them in the fork's Actions tab.
  Most other workflows ask for upstream's Blacksmith runners, which a fork does not have, so their
  jobs wait in the queue until GitHub cancels them. Disable the ones that run on push or pull
  request (such as CI) in the Actions tab.
- **Versions.** An empty `version` input releases `<year>.<MMDD>.<n>`, such as `2026.1030.1`. Clones
  of a fork also fetch upstream's `v0.x` tags, and a fork tag with the same name as one of them
  makes every later fetch fail with "would clobber existing tag". An explicit version must be
  higher than the installed one, or the update button never offers it. The committed
  `package.json` versions stay upstream's, and stamping the release version keeps the replaced
  one as `t3CodeVersion`: the model manifest's provider compatibility policies name T3 Code
  versions, so the server matches their `t3CodeRange` against it.
- **Windows signing.** Windows builds are unsigned unless the fork has the Azure Trusted Signing
  secrets described below. SmartScreen warns on the first install (**More info → Run anyway**);
  updates install without it.
- **macOS signing.** An ad hoc signed app cannot apply an update, because Squirrel.Mac only accepts
  a new version whose signature satisfies the running app's designated requirement, and an ad hoc
  requirement is that one build's hash. Every macOS build stops in its preflight without a
  signing identity, so Macs stay on the build they have.
  Without a Developer ID, use a self-signed one: every build signed with one certificate shares a
  requirement. Create it once, keep the folder, and add the base64 text and the password as the
  `MACOS_SELF_SIGNED_CERTIFICATE` and `MACOS_SELF_SIGNED_CERTIFICATE_PASSWORD` repository
  secrets. Losing it means installing the next build by hand.

  ```bash
  mkdir -m 700 codeship-signing && cd codeship-signing
  openssl rand -hex 16 > password.txt
  openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -subj "/CN=T3.CodeShip Self-Signed" \
    -addext "keyUsage=critical,digitalSignature" -addext "extendedKeyUsage=critical,codeSigning" \
    -keyout signing.key -out signing.crt
  openssl pkcs12 -export -inkey signing.key -in signing.crt -name "T3.CodeShip Self-Signed" \
    -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 \
    -passout file:password.txt -out signing.p12
  rm signing.key && base64 -i signing.p12 > signing.p12.base64.txt
  ```

  Self-signed builds are not notarized. The first time a Mac opens a downloaded build, macOS
  blocks it: open it from **System Settings → Privacy & Security → Open Anyway**. A Mac running an
  ad hoc build installs the first self-signed one by hand; later releases update in place, and
  privacy permissions carry over between them. Keychain access does not, because macOS tracks it
  by Apple Team ID, so builds without one never use the Keychain: they save the T3 account sign-in
  and the saved connections unencrypted, in files only the user can read
  (`apps/desktop/src/app/DesktopKeychain.ts`).

## Release notes for every shipment

Every change shipped to `main` adds a fragment, `docs/release-notes.d/<YYYY-MM-DD>-<slug>.md`, in
the same delivery, including fixes, maintenance, and documentation-only shipments. The slug uses
lowercase letters, digits and hyphens. The fragment holds one entry, whose date matches the file's
name and whose title no other entry of that date uses:

```md
## YYYY-MM-DD — Short title

- What changed for users.
```

A shipment does not edit [`docs/release-notes.md`](../release-notes.md) or another change's
fragment, so landings and the upstream sync never conflict over notes. Entries already on `main`
stay word for word.

The notes people read are that file with the fragments compiled in, newest date first. Within a
date, fragments come first, in file name order. `.github/scripts/release-notes.cjs` compiles them
where they are read: the web build bundles the result into the Release notes dialog, so an older
install never presents newer changes as already installed, and fork release preflight and the
GitHub release body compile the released commit. Neither a landing nor a release writes the result
back: that would put an edit of the shared file into every push, or move `main` under the lander
that holds the turn. The upstream sync alone moves fragments into the file
(`node scripts/upstream-sync.ts notes`, through `release-notes.cjs compile <base-ref>`), which
keeps the folder small. It moves only fragments its base already holds, and the check accepts an
edit of the file only for those.

`vp run check:changed` compares notes against the branch base, a push to `main` runs the same
check against the remote's `main` (`.vite-hooks/pre-push`, which also requires a check:changed
pass for the pushed tree), and fork release preflight rejects a push without a new fragment before
building installers. The GitHub release uses the same notes, adding all entries since the previous
published release when several pushes were combined. Rebuilding the same source uses its newest
entry.

## Landing metrics

`node scripts/landing-metrics.ts` reads this clone's landing records (`t3-landing/landings.jsonl` and the rotated `landings.1.jsonl` in `git rev-parse --git-common-dir`, described in [Landing on main](./development.md#landing-on-main)) and prints one row per UTC day. It only reads. `--days <n>` keeps the newest days, and `--file <path>` reads another machine's copied file.
Repeat `--file` with each machine's copied files to report the fleet: the records merge before the percentiles are taken, which the per-machine `--json` totals cannot do.
An offloaded landing is recorded by both the clone that submitted it and the landing host, so the merged attempts and lost time count it twice.

The text report ranks the ten files involved in the most failed rebases for the selected days. Use it to find where parallel changes frequently collide. It also counts conflicts whose records have no paths, including older attempts.

`--json` prints the daily totals for a task to post. It carries no branch, commit, path or machine name. The server's cap tuning (`apps/server/src/peer/RepoCapTuner.ts`) aggregates with the same code (`packages/shared/src/landingMetrics.ts`), and tasks that batch landings read this shape, so a field changes meaning or goes away only with a new `schema` number:

- `schema` (1), `skippedLines` (lines that were not a record of schema 1 or 2), and `days`, oldest first.
- Each day: `date` (UTC, `YYYY-MM-DD`), `attempts` (every `land` run), `landings` (`status: "landed"`), `attemptMinutes` (their summed duration).
- `failedChecks`: `attempts` and `minutes` of runs that ended in `check-failed` or `windows-check-failed`, and `share`, their time over all attempts' time from unrounded durations, 0 to 1 (null when no run took time).
- `failures`: for each class (`check-code`, `check-repeat` for a tree that already failed, `check-infra` for a check that failed with no failed step, `windows-test`, `windows-infra`, `conflict`, `other`), `beforeWait` and `afterWait` counts of attempts that did not land. `underTurnCheck`: `ran`, `failed` and `rate` of the Linux check under the turn, apart from conflicts.
- `timeLost`: `attempts`, `minutes` and `share` of every attempt that did not land, conflicts, errors and lost turns included, and the same `attempts` and `minutes` `byStatus` and `byStep` (the record's `failedStep`, or `unattributed` for a record without one). Keys without attempts are left out.
- `queueing`: `minutes` of `localSlotWait` plus `checkSlotWait`, and their `share` of the time of schema-2 attempts (null when none).
- `speculative`: `ran` (runs that started a speculative pre-check), `reused`, and `rate` (null when none ran).
- `installs`: `ran` and `skipped` dependency installs in the landing's checks, and `skipRate` (null when none). A reused checkout skips an install whose inputs are unchanged.
- `testCache`: `hits` (test groups `check:changed` replayed from its cache) and `misses` (groups it ran), and `hitRate` (null when it reported none).
- `remote`: `ran` (runs offloaded to the landing host), `refused` (runs refused because its probe failed), `share` (`ran / (ran + refused)`, null when neither), and `byReason`, the refusals counted by `remoteFallback`.
- `phases`: for `waitForTurn`, `preWaitCheck`, `underTurnCheck`, `windowsCheck`, `leaseHold`, `localSlotWait`, `checkSlotWait`, `turnSlotWait`, `testCachePublish`, `rebase`, `preWaitWindowsCheck`, `remoteProbe` and `remoteLand`, the `count` of runs that had the phase and its nearest-rank `p50Ms` and `p90Ms` (null when none had it). `leaseHold` is the time a lander holds main's turn. `testCachePublish` is the time `check:changed` spent publishing passed test groups to its shared cache, while its tests ran and after them, including the input checks before each publish. `localSlotWait` and `checkSlotWait` count schema-2 records only, since schema 1 wrote them only when a lander waited. `turnSlotWait` is the part of `checkSlotWait` that passed under main's turn, present for a landing whose check ran under it. The phases overlap: `checkSlotWait` and `testCachePublish` are inside `preWaitCheck` and `underTurnCheck`, `preWaitWindowsCheck` is the wait left after the local check, and `leaseHold` holds `underTurnCheck`, `windowsCheck` and `push`.

### Landing CPU priority

On managed Linux servers, the landing check uses CPU weight 1000 under the lease, 300 for the queue head’s speculative check and 100 before waiting. A speculative check still running when the turn arrives takes the higher weight, and its waiting steps take test slots ahead of every other run, as those of a check started under the turn do. Only its remaining local work counts toward the under-turn duration. CodeShip reuses the command scope to keep cancellation and memory limits intact. Outside CodeShip it probes a transient systemd user scope. When unavailable, checks retain their normal priority. Chat test commands use weight 20 and a soft memory threshold 1 GiB below the hard limit when CodeShip manages their memory. The configured slot count stays fixed. Chat checks limit requested Vitest workers and Go parallelism to a share of the cores per slot. Landings retain the full shared worker budget.

Set `T3_LANDING_CPU_WEIGHTS=off` to disable weighting or `on` to force it. By default two UTC days with weights alternate with two without. Compare the same UTC hours across both periods using `checkLoads` (class, scope, CPU pressure before and after), `underTurnCheckByScope` and daily landings. The comparison excludes records without an eligible experiment arm and checks whose priority change failed. The text and JSON reports flag a daily median above 130% of the earlier daily medians’ median after three baseline days and three checks that day.

### Implementation admission

Under the fleet repository cap, the ten-minute window starts with the last successful capacity observation.
If a probe fails, the answer is unreadable or the link list is unavailable, the last reported active slots, finished changes and machine limit still count during that window.
The server discards those counts as soon as the peer reports a different process boot ID, even if the rest of the capacity probe fails.
At ten minutes or more, a missed probe parks the slots and new starts can use them.
If the server has gone ten minutes without checking capacity, the first miss can park the slots immediately.
Further misses never extend the deadline.
Local status checks the stored links without contacting other machines. It hides parked details when it cannot verify access and discards them when a link is removed, rejected, expired or replaced, or linking is disabled.

Call `orchestrator_capabilities` with `view: "full"` and check `capacity.parkedImplementationSlots` for the machine, repository key, slot count, reported thread IDs and age of the answer in milliseconds. Repository aliases can describe the same slots. A `repo_capacity_full` refusal lists parked holders separately from the active count. The age of the answer tells you when the machine last reported capacity, even if the thread opened days earlier.

The next successful capacity probe replaces the cached counts. If returning work puts the repository over its limit, the server logs `repo-capacity.peer-return-overshoot` with the active count, limit and excess. Existing work continues and ordinary new starts wait for space.

A Priority 1 or blocking launch passes `capPriority: "blocker"` and a `scopeKey` to `delegate_task`, `create_threads` or `t3_thread_launch`. If a full machine or, in shadow mode, a full repository cap refuses it, the launch takes a place in line for the chat that asked. Ordinary starts are admitted only if they leave room for every older place, and their refusal says how much is held.

- **Enforce mode:** each place holds a seat on its own machine, against new work in any repository. While main of the launch's repository is red, the launch keeps its place but frees the seat for other repositories. A child joining the work of its own chat passes red main, so its place keeps the seat.
- **Shadow mode:** each place holds a slot of the repository cap, on this machine and on linked ones. A launch waiting for a machine seat, or already offered its slot, also holds a seat on its machine.

When there is room, the server wakes the waiting chat to retry and holds the place for 30 minutes, then offers it to the next in line. If red main, short memory or low disk space refuses that retry, the refusal says so, the launch keeps its turn and the server wakes the chat again once the launch can start. Short memory and low disk space do not free the seat for other work. A launch that one of them refuses before it has a place takes none: one refused by short memory waits with the held messages and starts by itself.

A place lapses after 24 hours without room unless a refused retry renews it. It also ends when its chat is archived or deleted, when that chat's matching blocker launch in the project is admitted, or when current capacity can no longer fit it (waking the chat with the new limit). Places survive a restart and are listed oldest first under `capacity.slotReservations`.

Servers start in enforce mode by default. Both modes enforce the local machine budget across repositories, including starts in progress.
Enforce mode uses the health of main for ordinary writers. Set `T3CODE_IMPLEMENTATION_ADMISSION=shadow` to restore the legacy fleet repository cap.
The server records the gate it reached, memory and free check slots in `repo-admission-decisions.ndjson`. A full machine needs no peer probe.
Copy the journal and its numbered rotations to compare the decisions. Keep rotated logs for at least 14 days while collecting them.

The machine gate counts occupied implementation seats. Its default limit is the smaller of one seat per available CPU core and one seat per 2 GiB of total RAM after reserving 6 GiB. Both counts round down to whole seats. Set `T3CODE_MACHINE_IMPLEMENTATION_SLOTS` to a nonnegative integer on the server to override it, including zero to stop autonomous starts. Restart the server to apply the setting. MemoryAdmission continues checking live pressure.

Seats count implementation threads only. Plan, review, research, design and brainstorm threads hold none and live memory is their gate, so a reviewer runs beside the chat that asked for it, even on a one-seat machine. Starts exempt as `broken_main`, `incident` or a person's request bypass the seat limit because seat holders may be waiting on that fix; they hold their seats while starting, so ordinary starts cannot take them. Every new worktree still needs enough space on the machine that will create it.

A machine seat belongs to a running turn. A turn blocked on another thread lends its seat to a child running below it on the same machine, and keeps it otherwise.
A chat whose turn has ended holds no seat, whether it waits for a command or a delegate, has unlanded work, is on a usage hold or watches a pull request. It keeps its repository slot.
The command queue limits the memory and CPU of running commands, and check slots limit `check:changed`.

The result of a command or delegate asks for a seat before it starts the chat's next turn, including one that arrives while the chat still works or an update drains it.
On a full machine it waits with the held messages and starts by itself. Results start in the order they arrived, ahead of held messages, new work and blocker places, and keep that order through a restart. While one waits for a seat, every later one that needs a seat waits too.
That order is judged when a seat is given. A result whose chat is still in a turn holds nothing back until the turn ends, and then takes its old place in line. A waiting message never starts ahead of a result that reached the same chat, unless a person starts it.
When a restart cuts the chat's own turn, its results first wait for that turn to continue.
A result finishes work that is already under way, so only the seat limit and a seat reserved for a scheduled drain hold it back. Red main, a full repository cap, short memory and low disk space do not.
A result for a plan, review, research, design or brainstorm chat needs no seat, and one for an exempt schedule's chat is never refused one.

A queued message to a chat that already holds a slot competes only with running work. The journal marks these decisions `continues: true`.
A message to a chat waiting for its own command uses the slot that chat holds, so it starts even when the repository is over its limit, but it needs a free seat.
A message held for a slot also starts once a turn of its chat that ended after it arrived has completed, as one sent during that turn does. A failed or stopped turn leaves it held. So does a turn a person started: it never waited for a slot, so the one it frees goes to the front of the line.

A chat at its project's root can run its commands in another repository's checkout. Its automatic wake then also waits for that repository, so its first command is not refused right after the turn starts.
The wake looks at the last finished turn that started commands and at any checkout refused since. In enforce mode it follows the main of the repositories it works in, not the one of the root it starts from.
Waiting there holds no slot, and the command is still checked when it starts.

An idle chat releases its repository slot when its checkout is clean and HEAD matches a watched, open, non-draft pull request into the default branch.
The pull request must have no request for changes, failing check, conflict or required rebase.
A checkout whose remote names no default branch stays counted.
A new turn, uncommitted changes, a different HEAD or a pull request that needs rework restores the repository slot.
Neither an idle checkout nor a command result awaiting delivery occupies a machine seat.

The oldest submitted chats release their slots first, up to the repository's cap.
Set `T3CODE_SUBMITTED_RELEASE_LIMIT` to a nonnegative integer to change that limit, or to zero to release none.
The rest keep their slots as idle chats. Each journal line records `submittedReleased`, the number of chats released in that repository.
A submitted chat that wakes takes back its slot as an idle chat would, so its wake competes only with running work.

A run condition that finds no work records `no_work` even on a full machine. The live-run limit still holds the check back. A memory shortage holds back only the chat, unless pressure is critical.
A scheduled drain that passes a preliminary capacity check has priority for one local seat until it reserves the seat or abandons the start.
If the machine is full, the drain gets priority across repositories until it retries, including while it rechecks the queue.
This stops another writer from taking the last seat between attempts. Other free seats remain available.
A retry that finds no work releases priority. An abandoned retry loses it after two retry intervals or a server restart.
Look for `reservedForDrain` on a writer's refusal in the admission journal.
Scheduled receipts distinguish `machine_full`, `drain_priority`, `main_red` and `repo_capacity`. A shared task records `older_retry` when it gives another task its place. Memory and disk refusals retain their own reasons.
Three consecutive `machine_full` skips for a scheduled drain produce one warning in the server log. Check which turns hold seats.
`capacity.occupiedSeatsByReason` in the full capabilities view and `occupiedByReason` in the admission journal split the occupied seats into turns, commands and delegates.
Only turns should fill a machine: a full one with command or delegate seats is counting chats that run nothing.
Each journal line's `occupied` is those three plus `pendingSeats`, the seats of starts still being made.
When the server cannot read the seat count, the journal sets `capacityUnread: true` and omits the counts.
The full capabilities view reports the machine limit as `occupiedImplementationSeats` and omits `occupiedSeatsByReason` until the count is available again.

In enforce mode the repository gate holds new implementation starts while main is red. Changes waiting to land never hold a start: they are counted, oldest ready first, to order the drain. A schedule dedicated to review, landing, or rework can pass that gate with `capExemption: "drain"`. A message to a chat with a change under way, ready to land or sent back for rework (an open, non-draft pull request not merged yet, or a review since its last landing), passes it only when the sender is a review thread, or the latest prompt from a person or schedule that reached a turn there came from such a schedule: an open pull request alone does not show that the message continues it. A sender in a linked environment counts when that environment judges it so from its own records, so upgrade the sending machine for its reviewers to count. A held send that a repository gate or the seat limit refuses holds back only itself, one the repository cap refuses lets past only sends that take nothing it waits for, and review feedback queued behind it on the same chat can start first. Short memory holds back every held send behind the one it refuses, except an exempt schedule's and one to a chat that will not land work. Every drain still needs a machine seat and live memory. A later turn of a schedule's chat, such as the one that reads a delegated result, keeps the schedule's exemption until a person gives that chat other work, so it never waits behind a cap its first turn passed. The admission journal records a schedule's purpose. Use `schedule_task` with the existing `scheduledTaskId` to mark PolyBot PR Reviewer before upgrading to enforce mode. Upgrade every machine that syncs the task before setting `drain`. Shared copies omit the setting for older recipients, preserving their local value. An edit on an older machine can publish a newer revision with `capExemption: null` and clear `drain`. Set `drain` again after such an edit. The capabilities report includes the machine limit and its derivation. The reported fleet sum includes recently observed machines and is informational.

In shadow mode (`T3CODE_IMPLEMENTATION_ADMISSION=shadow`), the server tunes the per-repository implementation cap from yesterday's `waitForTurn` counts and the day's fewest free check slots. Linked machines publish their counts in `orchestrator_capabilities`. The server keeps the result in `repo-cap-tuning.json` in its state directory. Each machine first adopts the newest decision a linked machine published (the lower cap for the same day), so machines that skipped days do not drift apart.

The tuner waits for a successful link listing and fresh capacity samples from all linked machines before updating the daily minimum or deciding a cap.
If a machine cannot read its landing history, the tuner leaves the day open and retries on a later check.
It makes one decision per completed UTC day and keeps the automatic cap between 3 and 8.
It pools the machines' landing wait counts at each threshold. A median wait under 2 minutes, with at least 4 free check slots at every sample that day, raises the cap by two. A wait under 10 minutes with at least 2 free slots at every sample raises it by one when the two-slot criteria are unmet. A median wait over 60 minutes lowers the cap by two, and a wait over 30 minutes through 60 minutes lowers it by one.

Both modes apply the machine seat limit, including to projects without a Git repository.
Enforce mode is the default and gates ordinary writers on the health of `main` rather than the legacy fleet-wide repository cap.
Check `repo-admission-decisions.ndjson` for gate refusals, memory state, and gate evaluation latency, and check server logs and landing metrics for out-of-memory errors or conflict retries.
To restore the legacy fleet cap, set `T3CODE_IMPLEMENTATION_ADMISSION=shadow` and restart the server. The machine seat limit still applies.

## Repository capacity replay

Run the replay on each machine that recorded skips. Take a consistent SQLite backup of its `statev2.sqlite` with the SQLite backup API. Copy `scheduled-task-launches.ndjson`, `boot-service.log`, and their `.1` rotations from the same server's logs directory. Use the same exclusive UTC end time on each machine, at or before snapshot capture.

```sh
node scripts/repo-capacity-replay.ts --db /path/to/backup.sqlite --logs /path/to/copied/logs --until 2026-12-02T23:08:27Z
```

The report defaults to seven rolling days and reads landing records from the registered Git checkouts on the machine. Run it where those checkouts and their logs still exist. It combines matching run and journal entries and counts consecutive two-minute deferrals for a task as one opportunity, using the first refusal seen in the window. Evidence on later retries is counted separately. Aligned deferrals with the same task and scheduled time count once. Compare represented attempts for current tasks with the daily SQLite counters for complete UTC days. The report lists journal entries for removed tasks separately because removing a task clears its counters. Log rotation can hide older attempts.

The coverage denominator includes unknowns. The replay allows two minutes for a standalone landing command to finish after a push and for a parent to receive a terminal child’s result. It assigns the zombie bucket when distinct recovered stale slots match or exceed the shortfall against the recorded cap. Competing work on a delegate’s parent disqualifies that holder. Shared landing units and ambiguous shell commands can remain unknown. An active-count/cap pair alone cannot establish that every active slot is doing live work. Current peer or provider status is unsuitable for historical decisions.

If a contemporaneous source retained decision evidence, pass `--observations <path>` with a JSON array keyed by `taskId` and ISO `scheduledFor` on that machine. Supply only observed facts. Omit fields when evidence is missing.

- `quota` is `blocked` when all eligible provider routes lacked allowance, or `available` when one had allowance.
- `otherRepos` is `open` when another eligible repository had a slot, or `full` when all were checked and none had room.
- `placement` is `sent-to-server` when the same opening went to the server while the reporting machine was idle and eligible, or `no-opening` when placement could not help.
- `liveSlots` and `limit` are the verified live slot count and cap for the target repository. A truly-full classification also requires available quota, full alternate repositories, and no placement opening.

When several positive causes apply, quota comes first, then a zombie holder, spillover, and placement. For truly full opportunities, the report samples the first landing in the same repository in the next hour and shows the mean recorded wait for the landing turn. The recheck share uses landings with observable phases.

## Every push to `main` releases

Every push to `main` on the fork publishes a signed desktop release (`.github/workflows/release-fork.yml`) so installed apps offer it through the update button. Add no path filters, approval steps or other conditions that let a push skip it; a manual `workflow_dispatch` run is only an extra way to set a version.

A release run can stay `queued` for an hour while later commits release first, so do not watch a commit's own run. Fetch tags and test `git merge-base --is-ancestor <commit> <tag>` against `gh release list -R GigaZoro/CodeShip`. `t3_environment_read` shows the `serverVersion` a machine runs and the `serverCommitSha` on `main` it was built from, so `git merge-base --is-ancestor <fix> <serverCommitSha>` tells whether it has a fix; `buildDirty` marks a build with commits or edits beyond that commit, and `null` means its source is unknown. The desktop app installs an update only from its update button unless `installUpdatesAutomatically` is on.

## Auto routing report

Run the local read-only report on a consistent copy of the server database. The optional ISO
timestamp limits the report to decisions made since then.

```sh
node apps/server/scripts/auto-quota-report.ts /path/to/copy/statev2.sqlite 2026-11-26T00:00:00Z
node apps/server/scripts/auto-quota-report.ts --replay-only /path/to/copy/statev2.sqlite
```

The report links the first recorded choice for each request to the actual run. It counts requested
workflows, required rounds, quota stops and completed ordinary work. Older records may also
contain a comparison with simple account rotation. It counts each declared workflow once, including
requests refused before a participant could start when the caller recorded that refusal. Only
declared panels enter the panel metrics. An undeclared brainstorm can appear as ordinary work.
Open workflows remain pending. Latency measures elapsed time from dispatch entry to an attributable
native start with a provider-assigned turn ID. The expiry count covers completed turns whose native
start is timed and whose dispatched profile matches the proposed route. Idle expiry and external
consumption cannot be attributed to that turn. Unlinked requests and decisions outside the latest
16,384 records cannot establish outcomes. Decisions with missing workspace funding evidence are
counted separately. Missing billing, quality, ownership and avoidability evidence stays unknown.

The replay runs today's ranking policy on anonymous candidate facts captured before dispatch.
Use `--replay-only` to skip loading the run history. A floor violation means choosing a draining
pool over a healthier eligible option. A money violation means choosing credits over an included
option. These are simulated choices. Actual charges and outcomes require separate evidence.
The shared 16,384-event journal keeps at most one snapshot per request. Snapshots over 64
routes or 64 KiB are omitted in full. Older, malformed and unfamiliar snapshots are skipped.

Auto has no switch. When its routing misbehaves, record the affected request and release a fix, or
roll the release back. Existing bound runs keep their route.

## Approval metrics

`node scripts/approval-metrics.ts <copy of statev2.sqlite> [--days <n>] [--json]` counts approval and question requests per answering client (the server stamps `answeredVia` from the connection's activity lease), with waited minutes (the time the blocked chat held its run slot), p50/p90, unanswered requests, and answers a phone gave while no web or desktop client was in use. It reads a copy, never the live database. `node scripts/landing-metrics.ts --approvals <copy>` adds the same counts to the landing report (as `approvals` with `--json`). Run it after two weeks to compare phone against desktop-only answering; the away-from-desk count is the share desktop-only answering could not have served promptly.
