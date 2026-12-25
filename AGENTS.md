# T3.CodeShip

T3.CodeShip is a minimal GUI for coding agents. A Node WebSocket server wraps provider CLIs and agents (Codex, Claude Code, Cursor, Grok, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx, and ACP Registry agents) and serves web, desktop, and mobile clients.

## What makes T3.CodeShip special?

We have over 500,000 users who love T3.CodeShip. It's important we maintain the things they love as we continue to iterate on the product. Here's a brief list of the things we can never compromise on.

### 1. Open at the core

T3.CodeShip is truly open. We share our roadmap, we share how we think about things, and of course we share all our code. A large number of our users run forks (our MIT license covers source code only, not T3 Code's trademarks or branding; see [TRADEMARK.md](TRADEMARK.md)). We work in the open, and should strive to stay that way.

### 2. Performance without compromise

We regularly audit for performance regressions, often caused by too much data over websockets, css animations spiking the GPU, and lists that are hard to render. Make sure all changes are considerate of performance impact.

### 3. Remote ready

The websocket layer (`t3`) enables remote features that are core to the product. Whether users connect over their local network, Tailscale, or T3 Connect (our tunnel solution, also in this repo), new features must be properly supported.

### 4. Multi-surface

T3.CodeShip has 3 key app surfaces. **Web** is two surfaces: the public "app.t3.codes" and the web app hosted locally by the `t3` command. **Desktop** is the Electron app most users install first; it bundles the server runner and can host remote connections from app.t3.codes or mobile. **Mobile** is a React Native iOS and Android app that connects to any T3.CodeShip server. New features support all of them where reasonable.

## A note from Theo

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

These instructions are "good defaults", not "hard rules"; the developer's preferences override anything here. Most contributions come from T3.CodeShip itself, often controlled remotely, so be careful about accessing data, killing dev servers, and anything that may damage the instance the contributor is using.

## Terminology

- **you**/**agent** = the agent reading this file. **we / maintainers** = Theo, Julius, and the people building T3.CodeShip. **user** = person driving agents in T3.CodeShip.
- Domain terms (environment, project, thread, turn, provider, checkpoint, etc.): [00_glossary.md](docs/internals/00_glossary.md).

## The three ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
2. **Writing to the live install.** `~/.t3/userdata` is the developer's real T3.CodeShip database, in use while you work. Reading or copying from it is fine. Never start a server against it, never open it read-write, never clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`. Setting them bakes localhost into the bundle and silently breaks every remote browser.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling frontend work done, walk this list and say which entries applied:

- **Entry points.** Chat view, Settings, command palette, and keybindings. Fixing one is not fixing the feature.
- **Clients.** Web, desktop (Electron shell/IPC), and mobile (React Native). Shared logic lives in `packages/client-runtime`.
- **Providers.** Codex, Claude, Cursor, Grok, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx, and ACP Registry each have an adapter. Every provider adapter needs a decision, even if the decision is "not supported here".
- **Agents.** Capabilities a user triggers should be service methods reachable by MCP tools and scheduled tasks, not inline handler code.
- **Contracts.** Wire changes go in `packages/contracts` so server, web, mobile, and desktop follow.
- **Reverse states.** Every way in needs a way out and a way to see it (snooze/unsnooze, close/reopen). A one-way door is a bug.
- **Connection modes.** Local, remote/relay, and tunnel; multi-device and multi-environment.
- **Translations.** UI text goes through `t()` and needs a Ukrainian catalog entry: run the `translate-ui` skill when `node scripts/i18n-catalog.ts check` fails. See [Interface translation](docs/internals/i18n.md).
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

- When asked to run the app, launch `/Applications/CodeShip (Dev).app`, which builds and runs this checkout; use another surface only when asked. A Linux server has no desktop app: run `vp run dev`, as [test-t3-app](.agents/skills/test-t3-app/SKILL.md) describes.
- `/Applications/CodeShip.app` is the production install built from committed code. Keep its data and browser profile separate from development.
- Dev servers use empty provider homes, so Claude, Codex, Grok and Pi show as signed out: two processes racing on a rotating refresh token sign the real account out. Cursor and OpenCode still use the real logins, so do not start turns on them in dev without need. `vp run dev --real-providers` opts in; use Replay (dev) otherwise. Details: [00_development.md](docs/operations/00_development.md).

See [00_development.md](docs/operations/00_development.md) for setup, ports, seeding (`vp run migrate-dev-db`), and [reusable dev auth](docs/operations/00_development.md#reusable-dev-credential). Agent-specific rules:

- **Worktree setup:** Wait, without editing files (setup fails on a changed checkout), while `.t3/setup-running` names a live PID; with no `.t3/setup-*` marker, run `vp i` yourself.
- **Process lifecycle:** Start dev servers, Metro, and builds from your own shell so they exit with your session; never detach them (`systemd-run`, `nohup`, `setsid`, `tmux`) unless asked. Stop them with your harness's own stop (`vp` does not forward SIGTERM to children).
- **Sharing (`vp run dev --share`):** Wait for `pairingUrl:` and hand the full URL to the user. Never wire `tailscale serve` by hand or open or consume the user's one-time link; mint another with `node apps/server/src/bin.ts pair`.
- **Test data:** Copy in (never symlink) and refresh `statev2.sqlite`, not `state.sqlite`; bring `secrets` / `settings.json` only if the flow needs them.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Run `vp run check:changed` on the committed head before any review round or branch push; `land` runs its own for `main`. **No repo-wide checks** (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless asked: CI does.
- Iterate with `vp test run <files>` (`-t "<name>"` for large files) and `vp run typecheck`. Run `node -e` snippets from the owning package (`effect` does not resolve from repo root).
- Follow [15_testing.md](docs/internals/15_testing.md) for what to test, draining async work (no sleeps/polling), web browser tests, and real-app [Scenarios](docs/internals/15_testing.md#scenarios).
- Every user-visible frontend change gets one integrated pass in a real client before it lands (primary agent only; subagents do not launch dev servers): `test-t3-app` for web and desktop, `test-t3-mobile` for mobile. Use the changed flow as a user would from each entry point and keep the screenshots; fix what feels confusing, slow, or inconsistent in scope and file the rest. Use the free `Replay (dev)` provider unless the change needs a real one (then its cheapest model).
- A test run keeps the version of each file it loaded first: do not edit files while a run that reads them is in flight, and rerun after an edit before trusting its result (`check:changed` fails such a run).
- Tests run on Windows too. Gate a POSIX-only test with `describe.skipIf(isWindowsHost)` or `it.skipIf(isWindowsHost)` (from `@t3tools/shared/testing/hostPlatform`) and a Windows-only one with `runIf`; never return early on the platform inside a test, which reports a pass that never ran.
- Tests make temp folders under `os.tmpdir()`; one that must stay in the checkout goes in a gitignored folder (`t3code/no-checkout-temp-dir-in-tests` enforces this).
- Bug-fix proof depends on the bug: logic, data, state, and protocol bugs get a failing test first; purely visual bugs get before/after captures and no test; a server-only fix with no visible surface ships the test plus a short runtime transcript. A bug reproducible in the web client can use `vp run scenarios:prove`. See [15_testing.md](docs/internals/15_testing.md).
- Use the [CodeShip verification and landing rules](docs/operations/development.md#checks).

## Evals

`evals/` checks how real models behave with model-facing text (agent instructions, MCP tool descriptions and schemas, generated titles). Before changing that text, read [evals/README.md](evals/README.md) and run the evals it names; a model-behavior bug fix adds a case that fails before it.

## Ship finished work

When a task changes this repository and is done, land it on `main` in the same turn as the [ship skill](.agents/skills/ship/SKILL.md) describes. That is the go-ahead `/ship` gives, so do not ask for it or wait for it. It holds in every chat, whoever started it.

- Land only through the ship skill’s `node .github/scripts/landing-turn.cjs land` with the proof in [Verifying](#verifying). The pre-push hook requires the landing turn, independent approval of the candidate and a `check:changed` pass for its tree against current `main`.
- Leave it on its branch, and say why in your report, when the developer asked for a PR, a review first, a draft, or no push; when a check still fails after you traced its cause; or when the work waits on a money decision.
- A subagent or delegated child never ships; the chat that owns the task lands it once, after integrating and reviewing its children's work. A scheduled task's prompt can add landing rules of its own.

## Pull requests

- Every shipment to `main` adds a release note fragment, `docs/release-notes.d/<YYYY-MM-DD>-<slug>.md`, in the same change, docs-only work included; never edit `docs/release-notes.md` or another change's fragment. See [Release notes](docs/operations/release.md#release-notes-for-every-shipment).
- Never make a PR unless the developer explicitly asks you to do so.
- This fork's GitHub Issues are off: implement fixes, and file what remains in the Azure DevOps project `CodeShip` ([Working notes](docs/operations/development.md#working-notes)). `gh` defaults to upstream: pass `-R GigaZoro/CodeShip`. `origin` is not always GitHub: check `git remote get-url origin` before your first forge command ([Forge mirror](docs/operations/00_development.md#forge-mirror-optional)).
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then the fix; end with the model and harness that did the work. UI changes need before/after images, motion or timing a short video, uploaded to GitHub, never committed.
- One request is one PR; split only when the maintainer asks. Outside contributions follow [one problem per PR](CONTRIBUTING.md#one-problem).
- When babysitting: call `watch_pull_request` and end your turn; never poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason, and stop when the bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` holds architectural decisions and their reasons, constraints that span components, and traps hard to see in the source. Before adding a paragraph, ask what a maintainer would get wrong without it; if the code answers it, leave it out.
- Do not enumerate fields, constants, timeouts or migration numbers, narrate control flow, keep file catalogs, or append PR summaries: they drift. A local reason goes in a short nearby code comment; link to source instead of copying it.
- When a documented decision changes, rewrite or remove the affected text instead of appending. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the product's voice, without implementation details: what a feature does, how to start, anything unintuitive.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files; keep temporary material outside the worktree. A merged PR is the implementation record.

## Where code lives

- `apps/server` - WebSocket, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers, checkpointing. Read [02_effect-services.md](docs/internals/02_effect-services.md) and `.repos/effect/LLMS.md`.
- `apps/server/src/persistence/CodeShipMigrations` - the fork's own schema changes. `persistence/Migrations/` is upstream's numbered sequence: a fork migration there collides with upstream's next id.
- `apps/web` - React/Vite UI. `apps/desktop` wraps it; `apps/mobile` is React Native; `apps/marketing` is the site.
- `packages/contracts` - Effect/Schema wire contracts plus small derived helpers. No heavy runtime logic.
- `packages/shared` - shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` - client connection and domain state shared by web and mobile.
- `automations/` - the prompts of the fork's scheduled tasks; `machine-config.json` declares where, when and on which model each runs. Change both, not only the app.
- `.repos/` - vendored read-only references; never edit or import from them (`vpr sync:repos` updates them; if sparse, `git show origin/main:.repos/<path>`).

### Internal docs by area

Read the matching doc in `docs/internals/` before changing code in that area; code review enforces them.

- Architecture & orchestration: `00_glossary.md`, `01_architecture.md`
- Server Effect services & errors: `02_effect-services.md`
- Providers & ACP: `03_providers.md`
- Auth, MCP, guest links, assets, security: `04_environment-auth.md`, `SECURITY.md`
- Remote routes, peer links, previews: `05_remote.md`; linked environments: `remote.md` (long, search it)
- T3 Connect & relay: `06_t3-connect.md`
- Server updates & crash recovery: `07_server-updates.md`; this fork: `server-updates.md` (long, search it)
- Telemetry & analytics: `08_product-analytics.md`
- Client connection & sync runtime: `09_connection-runtime.md`
- Web UI primitives, styles & React Compiler: `10_web-ui.md`
- Mobile layout, navigation & dev lifecycle: `11_mobile-layout.md`, `12_mobile-navigation.md`, `13_mobile-development.md`
- Translations & UI copy: `i18n.md`
- Writing & reviewing tests: `15_testing.md`
- Wire budgets, server metrics & perf: `16_performance-regressions.md`
- Repo & package scripts: `17_scripts.md`

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (server stays authoritative). Keep raw RPC clients inside `rpc/`.
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers; see [02_effect-services.md](docs/internals/02_effect-services.md).
- `apps/web/src/components/ui` exports own their look (`shadcn/no-restyle` enforces this); see [10_web-ui.md](docs/internals/10_web-ui.md).
- Inferred types over annotations. `any` is the enemy.
- Node's `spawnSync`, `execFileSync`, `execSync`, `execFile` and `exec` kill a child whose buffered output passes 1 MiB. A git call Node buffers sets `maxBuffer: GIT_OUTPUT_MAX_BYTES` from `.github/scripts/git-history.cjs`, workflow scripts included.
- Default to no comment; write one only for a constraint, external quirk, or invariant the code can't show (1–4 lines; `t3code/no-low-value-comments` enforces this).
- React effects only synchronize with external systems: derive in render, act in handlers, and state any remaining effect's reason via `// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`.
- No continuously repainting animations; they peg the GPU on high-refresh displays.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.
