# Monitoring

**Monitoring** shows where the time of your chats went and what slowed them down. Open it from
**Fleet** in the sidebar rail or the command palette, or on mobile from **Settings → Monitoring**. Bind
`monitoring.open` in **Settings → Keybindings** for a shortcut; it has no default.

A chat appears once it has settled and been analyzed. The page updates by itself when a chat
settles. A period ends with today, so after midnight press **Refresh**, or pull down on mobile, to
move it to the new day. A note at the end of the filter row says how many settled chats are still
being analyzed, and how many could not be analyzed, in the chosen project when you narrow by one. A
chat you rename or move shows its new name and project at once.

Totals, the trend and the breakdowns count every analyzed chat that settled in the period,
however many there are; a chat still being analyzed joins them once its analysis is done. Days
follow your device's clock, and every environment counts a chat on the same day.

## The overview

Choose 7, 30 or 90 days, then narrow by project, kind or model. The page reads every environment
you are connected to. Once one has answered or failed, a note names each environment whose
chats are missing from the sums: those still answering, and those that cannot be read, with the
reason. When one of those can be asked again, **Retry** does that, and reconnects one that is
offline. An environment that runs an older T3.CodeShip server is named too until you update it.

Below the totals, on the web:

- **Weak points** ranks findings such as repeated or slow commands, failed runs and low cache
  reuse. A run that a usage limit stopped counts under usage limits, not as a failed run. Each row
  includes a static rolling 7-day sparkline of the share of chats hit (by day settled, with gaps on
  days under 5 chats, **Rare** for low-volume codes, and vertical ticks on fix-chat dates). Select
  one to list only the chats it hit. **Fix root cause** starts a chat that reads
  the chats it hit, up to 20 that lost the most time, traces the weak point to its cause and fixes
  it. An overview fix lists any linked incidents in its first message and investigates the
  remaining chats. For a selection where every chat belongs to one incident, the button can
  open that incident's existing worker or start one on its owning machine. If you're viewing its
  evidence on another machine, Monitoring names the owner so you can open it there. Tracking-only
  incidents, mismatched host platforms, missing projects, and incidents paused after two failed
  workers show why a fix cannot start. If your selection spans several incidents, open a chat for
  the incident you want to fix. Replaced incident workers stay archived, and the current worker
  handles further fixes. Other fix chats run on the machine and in the project that lost the most
  time to the weak point. They start in a worktree if the project uses worktrees. The button
  appears only when that machine supports fix chats and your connection can start chats there.
  Expand **Fix chats** below the list to see chats started from this button across devices,
  with their start date, scope, live status, and an **Open chat** link. Choose **Not a
  fix** on a row (and **Undo** if needed) to exclude it from counts and verdicts without touching
  the chat itself. Once a fix chat settles, Monitoring compares chats created afterwards against an
  excluded 28-day baseline and shows an honest trend verdict (too early with an estimated check-due
  date, not seen since, lower, no change, back with a **Fix again** button, too rare to measure by
  trend, or not measurable).
- **Chats** sits beside the weak points on a wide window, and below them otherwise. Select a
  column heading to sort the list. **Show more** reaches every chat of the period. Select a chat
  to open its deep dive.
- **Outliers** names the slowest and most expensive chats and those with the most failures.
- **Where the time goes** splits each chat's lifetime, from creation to settling, into what it
  waited on: the model, commands, tools, approvals, the queue, usage limits, helpers, you, and
  the time before settling. **Steps** groups shell commands by what they were for. **Daily
  trend** and **Breakdowns** compare days, projects, kinds and models. These four start closed;
  select a title to open it, and it stays open on this device until you close it.

**Clear filters** removes the project, kind, model and weak point filters together. The period and
filters are part of the page's address, so **Back** from a chat, or **All chats** in a deep dive,
returns to the same view. Opening Monitoring from the sidebar, command palette or shortcut starts
fresh.

On mobile, the list shows the newest settled chats first. Select a weak point again to stop
filtering by it.

## A single chat

The deep dive shows a timeline of the chat's runs and helpers, colored by model, with markers for
events such as restarts and usage limits. Below it are the steps, the slowest and most repeated
commands, and the findings with advice on what to change. **Fix root cause** on a finding starts
a chat that fixes its cause in this chat's project. **Open chat** returns to the conversation.
