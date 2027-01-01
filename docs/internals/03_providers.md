# Providers

Provider protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../packages/provider-core/src/server/ProviderAdapter.ts). Orchestration and
clients read declared capabilities, never provider names.

## Identity and integration shape

- **App IDs are primary; provider IDs are refs.** Never match native provider IDs globally without
  provider/session/thread scope, and never let child provider turn completions close a parent run.
- **Route by provider instance, not driver kind.** Session state, catalogs, and credentials belong
  to a provider instance so two accounts on the same driver cannot share mutable state. Strip
  ambient credentials the instance did not configure.
- **Strict ACP compliance for non-first-party agents.** Generic
  [ACP Registry](../user/providers-acp.md) and local ACP commands follow the ACP specification
  strictly—never deviate from the spec or add agent-id checks, vendor extensions, or
  driver-specific workarounds in the shared ACP adapter for non-first-party agents. If an upstream
  ACP agent deviates from or lacks part of the spec, let orchestration degrade through capabilities
  rather than special-casing it here. Dedicated ACP flavors (over `packages/provider-acp`) are
  reserved for first-party drivers that need behavior outside the ACP spec; native
  `ProviderAdapterV2` adapters are only for non-ACP protocols.
- **Package boundaries.** Providers live in `packages/provider-<name>` (see
  [Pi](../../packages/provider-pi) as reference). Server code imports only
  `@t3tools/provider-core/server/*`, contracts, and shared, reaching host capabilities through
  `ProviderHost` rather than `apps/server`. Client definitions (`./client`) must stay browser- and
  React Native-safe.

## Where a provider fact goes

Code outside a provider's own files never compares a driver kind such as `"codex"` or
`"claudeAgent"`. The `t3code/no-provider-driver-branching` lint rule enforces this. Its per-file
baseline holds the existing checks and only shrinks. Put each fact about a provider in its home:

| The fact                                                                               | Its home                                                                           |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| What orchestration may ask of a session (goals, compaction, native subagent control)   | `OrchestrationV2ProviderCapabilities` on the adapter                               |
| Server work only one integration needs (session import, usage identity, quota sources) | A hook on its `ProviderDriver`, absent for the others                              |
| A static client fact (default model, icon, traits style, settings sections)            | Its `ProviderClientDefinition` in `packages/client-runtime/src/providerClients.ts` |
| A per-instance fact the client renders (flags, usage windows, option roles)            | A `ServerProvider` field the driver fills when it builds the snapshot              |
| Product policy across providers (ordering, which ones onboarding features)             | One list in the composition root, not a check per call site                        |
| Stored keys that hold a driver name (drafts, settings, usage rows)                     | Unchanged: renaming them loses user data                                           |

Fallbacks for servers older than a `ServerProvider` field read the field once, in the client's
compatibility code, so new code reads only the field.

## Choose the integration shape

The generic ACP integration excludes per-agent branches, private vendor RPC or HTTP calls, and
readers for a vendor CLI's credentials or history. A dedicated driver requires a maintainer's
explicit decision to own that integration. Existing exceptions establish no precedent.

Decline workarounds for agents that violate the ACP spec and ask the author to file an issue with
the agent's maintainer, including a minimal protocol transcript and the relevant spec section.
Missing portable capabilities belong upstream in ACP. Vendor-neutral primitives, including shared
ACP text generation and user-hosted HTTP quota sources, are welcome.

A misleading permission guarantee in T3 is a T3 bug. Correct the shared behavior so the capability
and permission claims match what the protocol can enforce.

## Honest capabilities and permissions

- **Declare only what the provider actually supports.** Turn off fork, rollback, steering, or
  subagent capabilities the provider lacks so orchestration degrades cleanly (for example, portable
  context handoff for forks). A capability left enabled that fails at runtime is a bug.
- **Never emulate missing permission modes.** Expose only modes the provider enforces natively; do
  not fake a mode by auto-answering approvals in T3. Unoffered stored modes fall back to Supervised.
  Pass native approval and question option IDs through unchanged, and ensure every request can be
  declined.
- **Hide plan mode unless it produces proposed-plan cards.**
- **Startup phases come from real signals.** An adapter reports the step a starting turn is on as
  `startupPhase` on its provider session, and only when the protocol says so: a notification or an
  awaited request with one meaning, never a timer. Clear it the moment the provider can be doing
  something else. Clients show it until the run's first output. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.providerSession`, so a phase that spans it must be on that record.
- **Reject conversation rollback before touching files** when the provider cannot roll back its
  conversation (see [checkpoints](./01_architecture.md#turn-completion-and-checkpoints)).

## Process, setup, and security boundaries

- **Health checks must stay passive.** Background status and model probes must never open a session
  that starts MCP servers, runs hooks, or launches a login flow. Reserve heavier probes for explicit
  refresh or setup.
- **A Codex process that will soon stop must not sync plugins.** Codex downloads the account's
  plugins at launch whenever plugins are on, and one stopped midway leaves its unpacked files behind
  for good. Turning plugins off also hides their skills, and signing the process out hides the
  downloaded ones and makes Codex clone a public marketplace instead. So skill reads launch Codex in
  a folder whose own config turns plugins off, and ask it about the user's folder, which keeps them.
  The skill list also shows a downloaded plugin that the account has turned off: Codex keeps that
  switch only in the memory of a process that syncs. A chat still skips the plugin.
- **Updates run only through a provably owning installer.** Prove ownership from the resolved
  executable path (or use a self-updater that checks its own install); leave ambiguous, pinned, or
  read-only installs (such as Nix) manual-only.
- **Attachments stay outside the project workspace.** Never copy uploads into the project tree to
  bypass a provider's sandbox or approval rules.
- **T3 MCP tools.** Inject the thread's authenticated MCP server so agents can reach T3 tools, and
  keep turns working if that server is unreachable.

## Model manifest

The bundled [`model-manifest.json`](../../apps/server/src/provider/model-manifest.json) enables
offline startup while remote fetches from `main` update metadata between releases. A bundled
manifest outranks the cached remote copy by `updatedAt`, so **bump `updatedAt` on every edit**.
Declare broken-version minimums in the manifest policy rather than as driver constants. Test catalog
and adapter semantics with synthetic model names so adding a model never requires duplicating config
in tests.

## Cross-provider traps and testing

Prove adapter behavior with replay fixtures recorded from the real provider and replayed through the
real orchestrator, adapter, and projections. Hand-written protocol frames guess at wire behavior; use
unit tests for pure logic and failure paths a real provider cannot trigger on demand.

Traps that have broken multiple adapters:

- **Lazy config advertisement.** Providers often advertise options only after a session opens or a
  model runs. Wait for advertisement before applying settings, and skip unoffered stored options
  rather than failing.
- **`"Default"` is a sentinel, not a model ID.** Never send it to a provider; clear or reset the
  session's model selection instead.
- **Early Stop.** Cancelling before the provider registers the prompt can be ignored or strand a
  session. Gate cancellation on the provider's turn-started signal.
- **Work outliving a turn.** Background tasks, subagents, and provider-initiated continuations can
  report after T3's turn settles. Route subagent updates by subagent (not active run), request
  continuations when needed, and report pending background work so idle cleanup does not kill the
  session.
- **Terminal settlement.** Every terminal path (completion, Stop, provider error, process exit) must
  settle open tool calls, subagents, and pending requests.
- **Usage limits.** Classify quota/rate-limit errors as `usage_limit` (with reset time when
  available) rather than generic failures.
- **Symlinked workspaces.** Test symlinked paths (such as macOS `/tmp`); providers that compare
  canonical paths break if cwd handling disagrees.
- **Git activity in chats without a project.** A run counts as recorded only after a canary in each
  shell the provider could start, and in each shell those can start by name or by path, because
  startup files can redirect only the shells a command starts. Every canary reports through Git
  itself; what a shell prints is no proof, since startup files print too. A command's arguments do
  not say which repository and settings it used, because variables can choose them, so Git records
  those variables too. One that can start a program, write a file or lead Git elsewhere has to have
  the value the chat was launched with (`LAUNCH_VALUE_ONLY` in `gitTraceReader.ts`) or one that a
  canary reported from a shell: startup files set some, and Git Bash gives Git a POSIX path such as
  `/dev/null` in Windows form. A test fails for any variable of the installed Git that nobody has
  judged. A Git process that ended before it reported them, such as `git status` outside a
  repository, can already have written a file or started a pager, so it never counts as harmless.
  Two inputs from the adapter record a false proof when they are wrong, and nothing fails. One is
  the provider's `ThreadGitTraceShellLaunch` profile, which names the shells it could start: recheck
  it against the CLI's source when its shell handling changes. The other is the environment, which
  must be every variable the agent process starts with, since the canaries run in it as it is. An
  ACP flavor that reports none is not recorded. Values count only from the run's private marker,
  never from the trace folder, where any command can write what looks like a canary. Claude also
  sources files its hooks write at any time, after the canaries, from one folder per native session,
  so a run stops counting when that folder fills or the chat moves to another session. Cursor,
  OpenCode, Muse Code and ACP Registry agents do not record Git activity, so their runs never count
  as recorded. What a registry or local agent does with its environment is unknown, so that holds
  for all of them.

## Auto funding

Declare `included` only when the executable account or model can use its
allowance without falling through to paid usage. Leave funding unknown when a login, model
name or quota reading does not establish this. If the destination can select a different payer,
set `auth.fundingScope` to `workspace` and implement `fundingForWorkspace` on the instance.
Auto and automatic switches at a usage limit call it with the actual launch directory and model
before choosing an account. Claude and Codex report funding only this way, so skipping the call
excludes both from selection.

Auto checks funding and credential ownership again before the first prompt. A negative answer
or `unknown` rules out the account. If a check times out or cannot read its input, fail with
`AutoStartAccountUnanswered` so the turn can retry without sending a prompt.

ACP agents can declare funding for each model
through `_meta["t3.codes/funding"]` on its model entry or model-select choice. That declaration
must hold across the workspaces where the instance advertises it.

A Claude setup token and a browser login may share a configuration folder. The token takes
precedence even when the CLI omits its source. Only a saved login can inherit account or workspace
identity from that folder. Verify its payer against the active credential before trusting workspace
funding. A usage window alone does not prove the payer. Because setup tokens lack `get_usage`
scope, Auto verifies them through static workspace/environment checks plus fresh streamed overage
telemetry confirming paid extra usage is disabled by policy (see
[claudeFunding.ts](../../apps/server/src/provider/claudeFunding.ts)), and stops an Auto-funded turn
if paid overage is reported mid-turn.

## Usage readings for Auto

Drivers that can report a complete allowance through events declare in `expectedRateWindows` the
account-wide meters that every plan reports. When a login only streams readings, Auto can use the
complete set without waiting for a full probe. An incomplete set stays partial. Auto cannot
compare a partial account's room, and orders it by reset only while no work is running on it. So
never declare a meter that some plans lack: Claude declares only `seven_day`, because plans without
a session limit never send `five_hour`. A meter the plan does send must still be fresh. A
model-specific weekly limit or a spending cap cannot stand in for a declared meter.

Keep the observation time on each meter. After ten minutes a reading is due for refresh.
Auto trusts it for a tenth of the window duration, bounded between ten minutes and one hour,
then discounts the remaining room as the reading ages. When age alone uses up a streamed reading,
the account becomes partial, not drained: only another turn can renew it. When the week itself has
reset since the last reading, Auto also no longer knows the next deadline, and other accounts with
known room would keep the work until that week was lost. So the account gets the next job, ahead of
other accounts and providers except one in the last day of its week, but only while nothing else runs
on it and at most once an hour: a login whose turns fail never gets a reading and would otherwise
take all new work. Such an account has no turn cost yet. A missing turn cost means unknown, so it
must never rank an account below one whose turn cost is known. Accepted workflows still come first:
an account whose effect on them is unknown gives way to one known to cost them nothing.

Auto compares providers before it picks an account, so both steps must agree on which account would
get the job. A session refill counts for a provider only on the account that provider would spend
next. A refill on any other account is never spent, and would keep taking work from the other
providers. Nor does it count when fixed work needs all that is left of a longer window, since the
turn draws on that window too. One decision cannot show this: test such a rule with a sequence of
jobs, against a provider with ordinary allowance.

When the newest result of Auto's jobs on an account is a failure, that account gets no priority from
a reset until one of those jobs works there or an hour passes. A start that fails uses no allowance,
so its readings stay good and the reset order would send it every job. A refused start is such a
failure even though its run moved: the run then names the account it moved to, and only
`autoRouteRefusals` still names the one that refused. Anything that judges an account by its past
jobs must read both. Date a refusal only by its own `refusedAt`: a running job can get a new
decision hours later, so no other time on the run says when an account refused. A rollback replaces
the run's status and end with its own, so take both from the run's last attempt.

Each account offers its newest model per family, so two providers can offer different versions of
one model. Allowance is never a reason to run the older one: compare versions across accounts after
the capability tier and before any reset. The older version stays in only while every newer one is
at its limit or less reliable: ready comes before draining, and draining before just failed. Paid
use, a sign-in, a seat promised to a workflow and an independent reviewer still come first, since a
newer version is not worth any of those. A newer version takes the place of the first older one it
replaces, both here and when asking for a workspace funding proof, which covers every model of one
allowance. Otherwise a model listed between the two would win. Compare accounts only by the version
`quotaAwareAutoModelVersion` reads. Two names are versions of one model only when nothing but the
version differs, so a name it cannot read has no version and competes as any other model does.

Save the provider's original measurement in quota history. Repeated events for a different meter
must never extend a reset or hold.

MCP usage meters report the provider's original `usedPercent` alongside Auto's estimate of
`remainingPercent`. The two can add up to less than 100 as the reading ages. Use fresh
observations for recovery thresholds. A projection alone cannot block an unattended resume.
An actual exhausted window still holds until its reset or the bounded fallback expires.

After restart, restore readings only when the active credential or login confirms ownership.
A Claude setup token has a provisional fingerprint local to this server. Never publish it as
a login key to linked servers. Restore neither permission to spend nor a positive balance
from cached telemetry. Overage events describe usage and cannot authorize payment.

Only declare `refillKind: "renew"` when a fixed period restores the full allowance. A rolling
meter, an unknown bucket or a spend cap can have a reset time without that guarantee. Auto
uses the declaration for pacing. Admission still checks current permission and actual limits.

Rank eligible profiles by the pools they charge. Two models on the same instance can have
independent limits. When per-turn costs are unknown, compare remaining percentages after
outstanding work. These estimates cannot prove that a workflow seat is funded. Only accepted
workflows reserve turns. A possible later review can influence a choice within a tier.

Only committed Auto decisions affect recency. A manual turn can inform cost estimates when
the same login and selection can be verified for that attempt. Leave older turns without this
evidence unattributed. See the [offline replay report](../operations/release.md#auto-routing-report).

## Process and account isolation

Accounts of one provider share MCP server configuration but never MCP sign-ins. OAuth servers
rotate refresh tokens, so a sign-in copied into a second credential store is retired when either
copy refreshes, and the other account is signed out. Codex also keeps these sign-ins in the OS
keychain, shared across every `CODEX_HOME` without a shared refresh lock, so an added Codex
account launches with the file store and keeps `.credentials.json` in its own shadow home. The main
Codex account does not get the flag: it shares `~/.codex` with other Codex apps, and Codex's default
store mode deletes the file entry whenever it saves that server's sign-in to the keychain.

All processes of one account do share its sign-ins, and a renewal must never present a refresh token
another process already used: ThreadPage then revokes the sign-in. Codex serializes renewals across
processes on one `CODEX_HOME`. Claude Code renews only in a token's last five minutes, under a lock
file in its config folder, but a process that waits for that lock longer than about ten seconds, or
gets a 401, renews without it. So an added Claude account's folder never links Claude's lock files
(a linked lock dangles once released, and Claude then never takes it), and
[the Claude driver](../../apps/server/src/provider/Drivers/ClaudeMcpSignInRenewal.ts) has Claude
renew each MCP sign-in four minutes before it expires, while the old token still works. A sign-in
that expired anyway (after sleep or a long restart) is renewed once before any new Claude process of
the account starts, and every process starting meanwhile waits for that renewal. When it fails, a
start waits for the next try itself, up to three a minute apart, since not every failed start runs
again (a delegated child's does not); then it goes ahead.

Portable context handoffs are textual summaries and never carry reasoning. Claude relies on that:
it binds saved thinking to the organization that produced it, so its adapter refuses to resume or
fork a native session on any other (`history_from_another_account`), and the turn continues in a
fresh session with a handoff. Auto routing keeps such a thread on its account while it has plan
room, since moving gives up the native history. A new path that reuses native history across
accounts needs the same refusal.
See [the check](../../apps/server/src/orchestration-v2/Adapters/ClaudeThinkingAccount.ts).

Claude resends every tool definition with each request, and a changed tool list loses the prompt
cache and needs a new process. So the tools an unattended chat goes without (`CLAUDE_ATTENDED_TOOLS`)
depend only on marks set when the chat is created, never on who wrote last. Name the built-in tool,
not only its MCP server: without `Artifact` in the list, Claude Code replaces a refused
`claude-artifacts` server with larger built-in artifact tools. A test compares the SDK's tool list with
the reviewed one, so an SDK upgrade that adds a tool fails until someone decides where it loads.

Antigravity separates account profiles per instance while sharing installed executables across the
environment. It forces file-based credential storage because the native OS keyring entry would
otherwise be shared across instances. The switch for that is the runtime's own and has changed
between releases: 1.5.25 obeys only `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`. Runtime updates arrive between
T3.CodeShip releases, so on macOS and Linux the installer starts a downloaded runtime in an empty
profile and rejects it if it signs in there. That shows the fault only while the keyring holds an
Antigravity sign-in. Before each launch a Google sign-in saved by an earlier runtime is copied into
the file 1.5.25 reads, so sign-out removes both files. The launch environment removes ambient Google credentials,
so an instance cannot silently use another account or billing project. The agent also resolves
its user-global skill directories and global MCP config (`config/mcp_config.json`) under that
profile. Skill directories link back to the user's real `~/.gemini`. The MCP config uses a symlink
on macOS and Linux and a tracked copy on Windows, where an atomic save breaks a hard link.
An account's own nonblank MCP config takes precedence. Text generation checks the config that
the next launch will load, even if the CLI has left an empty file in the profile. Hooks stay
private to the profile.

The runtime asks for a browser sign-in whenever it cannot renew the saved one within its own 15
seconds, also when it was offline or the machine slept through them, as a Mac does during the
seconds-long wakes of a closed lid. So with a sign-in saved, that request alone never signs the account
out: the failure is reported as a lost connection, and the status and models stay. The account is signed
out at the second such request that ran while the machine stayed awake and `oauth2.googleapis.com` was
reachable, or at once when no sign-in is saved. A usage read that works for an account shown as signed
out starts a session to load its models, which signs it in again without the user, at most every 15
minutes.
See [the sign-in check](../../apps/server/src/provider/antigravitySignInCheck.ts).

No driver may report an account as signed out because its sign-in check got no answer: an unknown
answer is `unknown`. A new driver needs a row in
[unansweredSignInCheck.test.ts](../../apps/server/src/provider/unansweredSignInCheck.test.ts), which
also names the drivers that still get this wrong.

An authenticated Antigravity session can return zero model choices during a transient `loadCodeAssist`
or DNS outage; that payload is degraded rather than an authoritative empty catalog, so the provider
retains cached models, learned thinking levels, and runtime modes under `status: "warning"` across
local health checks until a non-empty catalog arrives (only sign-out, disable, or uninstall clears them).
See [profile isolation](../../apps/server/src/provider/antigravityAuthSupport.ts).

"Antigravity model request stalled with no stream progress" names a symptom: the prompt was silent for
the stall limit. Look for the cause in the session's own log, the SQLite file
`antigravity-acp/conversations/<session>.db` in the instance's account profile. Open it read-only and
read the last rows of its `steps` table, whose payloads are protobuf with readable strings. A
`step_type` 17 row holding `502 Bad Gateway` and `model is currently unreachable` means the agent could
not reach Google (an outage there, or this machine's connection), not a fault in the adapter.
See [the step types](../../apps/server/src/provider/acp/AntigravityTurnOutcome.ts).

CodeShip stops the Antigravity runtime with a signal, so SQLite never closes those databases and each
keeps a write-ahead log (`<session>.db-wal`) far larger than itself. The driver opens and closes every
database whose log has been idle for an hour, which folds the log in and deletes it.
macOS's own `sqlite3 -readonly` cannot open a database without its log: use
`sqlite3 "file:<path>?immutable=1"` for one that has none.
See [the session files](../../apps/server/src/provider/acp/AntigravitySessionFiles.ts).

## Provider updates run only through the owning installer

A package manager runs only when the resolved executable's path proves it owns the install. Homebrew
and npm are proven by the real path (symlinks followed): a versioned keg or cask under
`brew --prefix`, or `<prefix>/lib/node_modules/<pkg>/` (Windows: the shim beside `node_modules`).
Native installer layouts and the global directories of pnpm, Bun, Yarn, and Vite+ may match on
either the resolved path or its real target, since those installers place real files or their own
symlinks there. Volta is proven by the package's image directory plus either its `volta-shim` link
or, on Windows, the exact cmd or bash forwarding script Volta generates; a custom script that merely
calls `volta run` does not qualify. When nothing is proven, Pi's and Grok's own updaters
(`pi update --self`, `grok update`) run instead, because each detects its installer itself; the
runner's version check catches an updater that exits 0 without updating. Claude, Codex, and OpenCode updaters only act on their own native layout, so
those providers stay manual-only unless that layout is proven. Mise is checked
first, since a `mise x` wrapper can sit at a native installer's path, and `MISE_DATA_DIR` can put
installs anywhere, so `mise which` is asked whenever mise is on `PATH`. Each driver names its fixed
mise tool; mise must resolve the binary and list it in an active install of that tool requested as
`latest`, which gets `mise upgrade <tool>`. T3.CodeShip keeps launching the configured path, so that
path must be a shim or under the tool's `latest` link, which the upgrade repoints: a version
directory (including one `mise activate` put on `PATH`) would keep running the old binary until mise
prunes it. Everything else mise touches (fixed version paths, pinned tools, wrappers, OpenCode 1.x,
whose mise tool crosses into 2.x) stays manual-only, so T3.CodeShip never edits mise config. Nix store installs stay manual-only too, since the store is read-only. `mise latest` supplies the version, because settings such as
`minimum_release_age` can hold mise behind npm. A Grok cask whose Homebrew prefix
cannot be verified also stays manual-only: `grok update` would install a second copy. npm updates pin `--prefix` because the
`npm` on `PATH` can belong to a different Node than the one that owns the provider. Homebrew
compares against `brew info` since casks trail npm by hours. Claude's native installs compare
against the release channel `claude update` follows (`autoUpdatesChannel` in Claude's settings,
read from downloads.claude.ai), because `stable` trails npm's `latest` by about a week and the
updater exits 0 without moving past it; other native installs compare against the npm registry.
A Chocolatey install of Claude stays
manual-only: its package directory is writable only by administrators, and `claude update` through
the shim installs a native copy elsewhere. The latest version comes from `choco search`, and the
card shows `choco upgrade claude-code` without running it.
See the [resolver](../../apps/server/src/provider/providerMaintenanceRunner.ts).
