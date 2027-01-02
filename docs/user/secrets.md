# Secrets

Keep credentials in 1Password instead of storing raw values in T3.CodeShip, and let agents request one-off secrets in a private card instead of chat history.

> Note: **Settings → Secrets** is in preview and may not appear in every build. In-thread secret request cards from agents work everywhere.

## Connect 1Password

In **Settings → Secrets**, choose the environment that runs the provider and click **Add provider**.
Install the [1Password CLI](https://developer.1password.com/docs/cli/) on that server and choose how it should read secrets.

- **Desktop integration** uses your signed-in 1Password app and may ask you to unlock or approve a read. Enter the account shorthand, sign-in address (without `https://`) or ID from `op account list`.
- **Service account** on macOS or Windows and **Linux service account** read authorized secrets without desktop approval. Follow the [service account setup guide](./secrets-1password-service-account.md) for your server.
- For a self-hosted Connect server, see [1Password Connect](./secrets-1password-connect.md).

## Use secret references

Credential fields in Settings (provider env vars, source control tokens, usage keys, device host tokens) include a source picker: choose **Value** for a literal value or select your 1Password provider and paste a reference like `op://vault/item/field`.

- Click the check button to verify a reference immediately.
- If a read fails, the message says what to do, for example to unlock 1Password on the server or to check the reference. Click **Refresh** in **Settings → Providers** after correcting the problem: it reads again what could not be read, and everything from a source that never asks you. T3.CodeShip keeps using the last value it read until a new one arrives.
- After you change a login that the 1Password app reads, click the check button beside its reference. **Refresh** does not ask the app again for a value that it already gave.
- A Claude plan account can use its plan login without the optional **API credits key**. An Antigravity account signed in with Google can run without its API key. An account that needs a key, such as a pay-per-use Claude account, waits until the key is readable.
- Removing a secret provider clears fields referencing it in T3.CodeShip without touching 1Password.

## When an agent asks for a secret

When an agent calls `request_secret`, T3.CodeShip displays a private card in the thread (web, desktop, and mobile) instead of asking you to paste into chat.

Before it opens a card, T3.CodeShip looks for a way that needs nothing from you: on a server with the shared agent setup, a list of commands that run with the access the server already has. The agent gets those commands instead of a card. The card opens only when the agent reports that none of them fits.

- The card names the website or server and the account it asks about, when the agent knows them.
- Enter a value (or pick a 1Password reference if configured and permitted) and click **Save securely**, or **Decline**.
- A field marked **(optional)** may stay empty. The agent is told that you gave no value for it.
- Values never appear in conversation history. For T3 tools, the secret is passed directly without exposing it to the agent; for shell commands, the card tells you that the value is written to a private temporary file readable by the agent's commands for ~24 hours.
