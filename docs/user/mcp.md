# MCP servers

MCP servers give Claude and Codex tools from other apps and services, such as an issue tracker or a
documentation search. Open **Work** in the sidebar rail, then **Extensions**, and choose the **MCP servers** tab, or **Open MCP servers** from the
command palette, to see every provider's servers on one page, add new ones, sign in to them, turn
them off, edit them, and remove them. With more than one machine, pick the machine at the top right;
the page remembers it.
Claude and Codex accounts on the same machine share their servers, so adding or removing a server on
one changes it on the others, unless you gave an account its own config directory. Each account
signs in to a server on its own, so each account gets its own list. Antigravity accounts load
the servers in `~/.gemini/config/mcp_config.json` unless the profile has its own nonblank MCP config.

New sessions load your changes. To use them in a thread that is already running, choose **Restart
agent session** in the command palette.

## Add a server

Choose **Add server**, give it a name, then pick a type:

- **Remote URL** for a server on the web. Most of these ask you to sign in once they are added;
  choose **Sign in** on the server's row. Add headers only for a server that takes an API key
  instead.
- **Local command** for a server that runs on the machine the provider runs on, such as
  `npx -y @upstash/context7-mcp`. Add environment variables for any keys it needs.

Claude adds the server for all of your projects. Both providers keep headers and environment
variables in their own config file, `~/.claude.json` for Claude and `config.toml` for Codex. Each
Claude account you add in T3.CodeShip keeps a copy of those servers in its own folder.

## Turn off, edit, or remove a server

- The switch on a server's row turns it off without deleting anything, and back on again. Codex
  sets `enabled = false` on the server in `config.toml`. Claude only turns servers off per project
  on its own, so T3.CodeShip adds the server to `deniedMcpServers` in Claude's user
  `settings.json`, which turns it off in every project. While it is off, `claude mcp list` leaves
  it out.
- **Edit** changes a server's URL and headers, or its command and environment variables. Saved
  header and variable values are never shown: their names appear with an empty value, and an empty
  value keeps the saved one. A URL that carries a key is not shown either; leave the URL empty to
  keep it.
- **Remove** deletes the server's URL or command and every key saved with it. To stop using a
  server but keep them, choose **Turn off instead**.
- With more than one machine connected, **Compare** marks each server that another machine lacks
  (**Not on**) or sets up with another address, command, or switch (**Differs on**), and lists the
  servers only other machines have. It is on by default, and your choice to turn it off is kept.
  It checks each machine's servers, which starts its providers, so it reads them only while this
  page is open. **Differences only (N)** is on by default while some server differs, with N the
  number of servers that differ on any machine, counting those only another machine has. It lists
  only those, and one line says how many identical servers are hidden, with **Show identical** to
  list them. Signing
  in or a failed connection is each machine's own state, not a difference.

## Sign in

**Sign in** opens the server's sign-in page in your browser. After you approve access, the dialog
finishes on its own. In the desktop app this also works for a server on another machine: the app
catches the browser's return on your computer and passes it on. From a web browser, or when the app
says the sign-in port is busy on your computer, the browser shows a connection error after you
approve instead. Copy the address from its address bar, paste it into the dialog, and choose
**Finish sign-in**.

**Sign out** removes the provider's saved sign-in for that server on this account only.

### Use a token from Secrets

For a Claude or Codex MCP server that accepts a bearer token, add a sensitive
environment variable to the provider account and select its secret source in
**Settings → Providers & models**. In the MCP server's **Add** or **Edit** form,
enter that variable's name under **Bearer token variable**. Use an HTTPS
endpoint. The provider sends the token in new sessions and stores only the
variable name in its MCP config. Clear the field to remove the binding.

Servers that require an OAuth grant use the browser sign-in above.

## Things to know

- Servers marked **Plugin**, **claude.ai**, **Managed**, or **Built in** come from a plugin, your
  claude.ai connectors, your organization, or the provider itself. Manage plugins on the Plugins
  tab and connectors on claude.ai.
- A plugin server marked **Not set up** has no address. Some Claude plugins, such as Anthropic's
  `engineering`, leave Gmail and Google Calendar blank for claude.ai to fill. Choose **Connect on
  claude.ai**, connect them there, and they appear here as **claude.ai** servers.
- Some plugin servers need a key in an environment variable, such as the GitHub plugin's
  `GITHUB_PERSONAL_ACCESS_TOKEN`. **Add variable** opens the provider's settings, where you can add
  it and mark it sensitive. Each Claude or Codex account keeps its own variables.
- Servers in a project's own `.mcp.json` belong to that project and are not listed here.
- Changing servers needs permission to manage providers on that environment. Without it the page is
  read-only.
