# ThreadPage notes

[ThreadPage](https://thread.page) is a separate note-taking app that keeps one thread of notes per
project, task or question. T3.CodeShip opens it from **Work** → **ThreadPage** in the sidebar rail or from
**Open ThreadPage** in the command palette.

The desktop app shows ThreadPage in place. In a web browser it opens in a new tab, because
thread.page does not allow other sites to embed it. ThreadPage links in chat, such as the note links
agents reply with, open the same way instead of in the thread's browser, which is not signed in to
ThreadPage.

## Where your notes live

Without a ThreadPage account, notes stay in the browser you write them in. In the desktop app that
is T3.CodeShip's own ThreadPage storage on that machine, which is separate from your regular browser,
your other machines, and the in-app browser of your threads. Clearing a thread browser profile does
not remove them.

To see the same notes on every machine, sign in with ThreadPage Pro in each place you use it. Pro
also lets agents read your notes. To back up local notes, use ThreadPage's own export.

## Let agents use your notes

Agents reach ThreadPage through its MCP server, configured in each provider on each machine that
runs them. For example, `claude mcp add --transport http --scope user threadpage
https://thread.page/mcp` for Claude Code, or `codex mcp add threadpage --url https://thread.page/mcp`
for Codex. See ThreadPage's [assistant guide](https://thread.page/help/connections/agents) for
access levels and its suggested work-log conventions.

## Manual steps

**Manual steps** lists the steps only you can do, from every machine: what agents put on each
machine's pending list in ThreadPage. Each list is a folder under a folder named **Machine inbox**
(such as `Work/Agent Maintenance/Machine inbox/<machine>`), and each step is a thread there with
the status **Waiting** whose description starts with `Hands-on:` or, for a money decision,
`Needs you:`. Money decisions come first. Open a step to read its newest note, which says what to
do; reply there when you are done. When the description also has a line `Chat: <link>`, holding a
T3.CodeShip thread link, the step shows **Open chat**, which opens the chat that set it Waiting.
That works when the app is connected to the machine the chat runs on.

Manual steps shows how many machines read ThreadPage and the age of the oldest successful
read. After two missed five-minute checks, the line says **stale**. A failed read names the
machine even when another machine can still load your list. If ThreadPage refuses a token,
choose **Connect ThreadPage** on that row to open the affected machine’s settings.

Agents also add a line `Class: <key> · Reason: <why> · Probe: <check> · Blocked by: AB#<id>`. The
class names the root cause; the reason says why a person is needed (money, bot check, legal,
hardware or break-glass); the probe is the check that closes the step once it passes; and the
work item fixes the cause. Two or more steps of one class, from any machine, show as one item under
**Same cause**, counted once, with the reason, how many steps on which machines, and the blocking
work item. Open it to see and decide each step.

Each machine also adds the sign-ins it notices itself, with or without a ThreadPage token: an
enabled provider account that is signed out, a Claude login that ends within 7 days or already
ended, a Codex account that [ChatGPT's app limit](./providers-codex.md#chatgpts-app-limit) stopped
(with **Switch sign-in** instead of **Sign in**, and left out of **Sign in to all**), and an MCP
server that needs signing in. Each names the machine and the account, comes
before the ThreadPage steps, and has **Sign in**, which opens that account in **Settings →
Providers** or that server on the **Extensions** MCP tab (on mobile, the Providers page, or
Capabilities narrowed to that server, whose row has **Sign in**). The step disappears by itself
once the sign-in works. A machine with two or more of them also has **Sign in to all**, which walks
through them in one dialog (on mobile, one page): expired logins, then signed-out accounts, logins
ending soon and MCP servers, each in its usual sign-in flow with **Skip** and **Next**, and a summary
of what is still pending at the end. An account's MCP servers are skipped when its own sign-in
fails. Servers that predate this list show only the ThreadPage steps.

Each ThreadPage step also gets an AI review without you asking: whether it really needs you, and
up to three suggested solutions, best first, with the exact command to copy when there is one. Tap
or click a step to read its review on the **Manual steps** page; a bot icon on a row means an agent
can do it without you. A new note in the step's thread refreshes the review, and **Review again**
asks for a new one. The review is written in the app's language (**Settings → General →
Language**), and once it is ready the step's text is shown translated into that language too;
the chat that **Choose** starts gets the step as it was written.

To act on a step from that page, press **Choose** on a suggested solution, or **Other…** to write
your own decision. Either one starts a chat under **No project** and opens it: its first message is
the step and your decision, and it asks the agent to carry the decision out and record the result in
the step's ThreadPage thread. The chat runs only on the step's own machine, because only that machine can do the step. When
the app is not connected to that machine, the card says so and offers no choice; the step stays on
the machine's pending list. For a money decision, the agent may spend only what
your decision explicitly approves. If a start fails, choosing the same option again continues that
start instead of opening a second chat; once a chat has started, choosing again starts another one.

To fill the list, create a token in ThreadPage under **Settings → Connections → Connect an
automation → Script or API**, with **Read only** access to the Machine inbox folder or all threads.
Save it in **Settings → Threads → ThreadPage** on one machine, typed in or as a
[1Password reference](background-service.md#use-1password-for-provider-variables). With a
reference, a token you rotate in 1Password is used the next time ThreadPage refuses the old one;
while ThreadPage keeps refusing it, the server reads 1Password again at most once a minute, then
less often, up to once an hour. A
[scheduled task's check](project-settings.md#read-and-write-threadpage-from-a-check) on a machine
uses that machine's token, so save one wherever such checks run, with **Can add notes** access if a
check adds notes, or **Can edit and organize** if it changes a thread's description or status. The token stays on its machine and is never sent to apps or checks, and every app
connected to it shows the list: on the **Manual steps** page (**Work** in the sidebar rail) and the command
palette, and on mobile in the thread list. The list never sends notifications.
