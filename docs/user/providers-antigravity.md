# Antigravity

T3.CodeShip runs Google's official Antigravity ACP agent on your selected environment, with a T3-managed CLI installation and sign-in separate from your terminal or IDE.

## Set up Antigravity

1. Open **Settings → Providers & models** (web or desktop), choose your environment, and enable **Antigravity**.
2. Install the managed runtime (requires 1.25+ GiB free disk space; supports macOS Apple Silicon/Intel, Linux x64/ARM64 glibc/musl, and Windows x64/ARM64).
3. Click **Sign in** and complete browser sign-in. Wait for T3.CodeShip to confirm access and load models. (Once installed, you can also sign in from mobile.)

- **Remote sign-in**: Paste the temporary code (or full URL) from Google's completion page into T3.CodeShip's code field.
- **Manual binary**: Install [Antigravity CLI](https://antigravity.google/docs/getting-started) and set **Binary path** to `agy`. Leave blank to use the managed runtime (or `PATH`).
- **Updates**: Click **Update Antigravity** in provider settings. T3.CodeShip requires Antigravity **1.5.1+** (1.5.22+ recommended); running threads finish on their original runtime.

### Sign-in methods

Choose **Sign-in method** in the Antigravity instance settings:

| Method                         | Credentials                                                             |
| ------------------------------ | ----------------------------------------------------------------------- |
| **Google account**             | Personal Google browser sign-in                                         |
| **Gemini Enterprise**          | Browser sign-in, GCP project, and GCP location                          |
| **Gemini API key**             | API key (no browser required)                                           |
| **Agent Platform / Vertex AI** | API key, or GCP project + location with Application Default Credentials |

API keys are stored outside `settings.json`, and ambient `GEMINI_API_KEY` / Google env vars do not override the instance's configured method.

### Sign in from a script

Run `t3 provider sign-in <instance> --json --expect-account <hash>` on the machine running the server. Use the instance ID of an enabled **Google account** provider. If the server uses a custom data directory, pass the same `--base-dir`. No CodeShip window is required.

Compute `<hash>` from the expected Google account's email address. Trim surrounding whitespace, lowercase the address, then hash its UTF-8 bytes with SHA-256 and use all 64 lowercase hexadecimal digits. CodeShip checks the verified Google address in a private profile before replacing the current sign-in. A different account or an identity that Google cannot verify leaves the current sign-in in place.

Keep the process running with stdin and stdout connected to private pipes. Each stdout line is one JSON object.

1. Read the `approval` line. Its `authorizationUrl` opens Google's approval page and `expiresAt` is the UTC deadline in ISO 8601 format. Treat the full link as private and keep it out of logs.
2. Write the code from the Antigravity completion page to stdin followed by a newline, or close stdin after writing it. The command refuses interactive input and codes passed as arguments.
3. Wait for the `signed-in` line and exit status 0. Its `accountHash` matches the expected hash. Errors go to stderr. A failed sign-in has no success line.

```jsonl
{"type":"approval","authorizationUrl":"<private link>","expiresAt":"<UTC deadline>"}
{"type":"signed-in","accountHash":"<hash>"}
```

| Exit | Meaning                                                      |
| ---- | ------------------------------------------------------------ |
| 0    | Signed in and verified                                       |
| 1    | Server, connection, approval, expiry or verification failure |
| 2    | No running server in the selected data directory             |
| 3    | Invalid instance or unsupported sign-in method               |
| 4    | Invalid input, including a code supplied as an argument      |
| 5    | The approved account differs from the expected account       |

Revoking the client session cancels its pending sign-in immediately. When the last connection closes, another client can start a new sign-in right away. If nobody does, the original session can reconnect and continue for up to two minutes, subject to the original approval deadline.

## Models, planning, and goals

- Models (including Claude and GPT when included in your plan) and thinking levels come from your Antigravity account.
- Auto never picks an orchestrator model, such as Gemini Pro Orchestrator: it runs several agents for each turn and uses many times a single model's quota. To use one, pick it in the model picker.
- Use `/plan` for planning, `/compact` to summarize (if supported by your runtime), or `/clear` for a fresh session.
- **Edit from here** starts a fresh Antigravity session with the kept conversation history.
- **Native goals**: Send `/goal <objective>` when supported by your runtime. Use **Stop** to interrupt, then tell Antigravity to stop pursuing it before starting new work (`pause`/`resume`/`clear` are not supported).
- **Subagents**: Batched subagent activity is inspectable read-only via **Subagent work** (**Work** on mobile).
- Antigravity creates empty `.gemini/skills` and `.agents/skills` directories in workspaces on start (untracked by Git).

### Skills and attachments

- **Project skills**: Loaded in priority order from `.gemini/skills`, `.agents/skills`, then `.agent/skills`.
- **Global skills**: Loaded from `~/.gemini/config/skills` or `~/.gemini/antigravity-cli/skills` (list `~/.agents/skills` in `~/.gemini/config/skills.json` or `.agents/skills.json` to include it).
- **Attachments**: Images and audio go directly to the model; PDFs and text files load as documents; videos and other files pass a saved file path (supported videos go natively to Gemini models).

## Multiple accounts and removal

Add a separate Antigravity instance in **Settings → Providers & models** for each Google account (runtimes are shared on disk).

| Action                              | Effect                                                                  |
| ----------------------------------- | ----------------------------------------------------------------------- |
| **Disable**                         | Stops sessions; keeps saved login and history.                          |
| **Sign out** (or `/logout` in chat) | Stops sessions and removes saved login; keeps history.                  |
| **Remove downloaded runtime**       | Deletes shared runtime after instances are disabled; keeps credentials. |

Antigravity loads MCP servers from `~/.gemini/config/mcp_config.json` on the environment host at launch. While the active config lists any servers, T3.CodeShip uses another provider for thread titles and commit messages.

A profile's own nonblank MCP config takes precedence. On Windows, a copy that matches the shared file follows future changes. A profile that lost its link before the upgrade may still use an older copy. To return to the shared config, delete or empty the profile's own `config/mcp_config.json` and start a new session.

During browser sign-in, chats continue using the current Google account. CodeShip stops sessions using the previous login after saving its replacement. Canceling keeps them running.

## Usage and troubleshooting

- Open **Usage** to see tokens and estimated API cost from Antigravity's local conversation history. With a Google sign-in and Antigravity 1.5.22+, **Usage > Limits** shows your Gemini and Claude/GPT allowances, read with `agy usage`. Business (Gemini Enterprise) sign-ins show a notice instead of limits; `agy usage` does not read them yet.
- After a failed check, CodeShip waits at least 2 minutes before trying again automatically. Repeated failures increase the wait to 5 minutes, then 15. Choose **Refresh limits** to retry right away.
- Use **Refresh provider status** (web/desktop) or **Refresh models** (mobile) to reload models and access.
- For `SUBSCRIPTION_REQUIRED` or account restriction errors, see [Google's account plans](https://antigravity.google/docs/plans).
- Google meters Antigravity in separate quotas: Claude and GPT models share one, Gemini models another, and Gemini Argon and Carbon have their own. When one runs out, only the models on that quota wait for its reset. Other models on the same account keep working, and a chat waiting on the quota resumes after the reset.
