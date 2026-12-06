# Machine resources

On web and desktop, open **Fleet** in the sidebar rail or select the machine badges at the bottom
of the sidebar. Both popovers show live machine load and end with **All machines and pairing**,
which opens the **Machines** page. You can also choose **Open machines** from the command palette.
On mobile, open **Settings** and choose **Machines** at the top.

The popovers show every machine without leaving your thread, and the **Machines** page shows the
same list. A healthy
machine is one line with its CPU, memory and disk use and how many of its threads are working or
need you, and the list starts with **All N normal** (**1 machine normal** with one machine). Only
what is out of the ordinary gets more:

- A bar for CPU, memory, swap or disk use at 80% or higher: amber, and red from 90%.
- A bar for a usage limit that is close to running out.
- For a machine that is offline, when it was last seen and **Reconnect**, or **Switch on** if you
  switched it off. A switched-off machine does not count as needing attention.

On the **Machines** page, **Details** under a machine shows all its readings: CPU use with its core
count and 1, 5 and 15 minute load averages, memory, swap, free disk space and how long it has been
up. On mobile, **Machines** shows these readings for each machine, this one first.

Values refresh every 5 seconds while the page or one of these lists is on screen, and machines are
not asked otherwise.

Disk space is for the drive that holds the machine's T3 home, where its worktrees live. Windows
machines show no load average or swap. A machine running an older T3.CodeShip shows only CPU
and memory until it is updated. On mobile too, a value turns amber at 80% and red at 90%, and an
offline machine shows when it was last seen and a button to reconnect it.
