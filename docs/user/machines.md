# Machine resources

On web and desktop, open **Fleet** in the sidebar rail or select the machine badges at the bottom
of the sidebar. Both popovers show live machine load and end with **All machines and pairing**,
which opens the **Machines** page. You can also choose **Open machines** from the command palette.
On mobile, open **Settings** and choose **Machines** at the top.

The popovers show every machine without leaving your thread. A healthy machine is one line with
its CPU, memory and disk use and how many of its threads are working or need you, and the list
starts with **All N normal** (**1 machine normal** with one machine). Only what is out of the
ordinary gets more:

- A bar for CPU, memory, swap or disk use at 80% or higher: amber, and red from 90%.
- A bar for a usage limit that is close to running out.
- The database's size, its growth a day and the days left, while that growth could fill the disk
  within a week ([what to do](./background-service.md#when-the-database-could-fill-the-disk)).
- For a machine that is offline, when it was last seen and **Reconnect**, or **Switch on** if you
  switched it off. A switched-off machine does not count as needing attention.

The popovers also offer linked machines you haven't added to this app. Choose
[**Add to this app**](./remote-access.md#link-another-environment) to connect, or dismiss
the suggestion on this device. You can still add it from **Settings → Machines & access →
Linked environments**.

The **Machines** page shows your saved machines as a table with one row for each:

| Column             | Shows                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| **Machine**        | The machine's name.                                                                                    |
| **State**          | Normal, needs attention, checking, offline or switched off, and when an offline machine was last seen. |
| **Working**        | Threads that are running.                                                                              |
| **Needs you**      | Threads waiting on an approval, an answer or a message from you.                                       |
| **Manual**         | Manual steps waiting on you for that machine, by its name. It shows a dash until steps have loaded.    |
| **CPU**, **Mem**   | Current use.                                                                                           |
| **Disk free**      | Free space on the drive that holds the machine's T3 home.                                              |
| **Tightest limit** | The usage limit closest to running out on that machine, with how much is left.                         |
| **Actions**        | **Details**, and **Reconnect** or **Switch on** for a machine that is not connected.                   |

Select a column heading to sort by it, and again to reverse the order. Counts, CPU and memory start
with the highest, the others with the first or tightest. A machine without a reading stays last.
**Details** opens a row to show all its readings: CPU use with its core count and 1, 5 and 15
minute load averages, memory, swap, free disk space and how long it has been up, with links to
**Machines & access** and **Usage limits**. On a narrow window the table scrolls sideways inside the page.

**Machines & access** in the page header opens Settings > Machines & access, where you pair
machines and manage who can connect, and that page links back to **Machines**. On mobile,
**Machines** shows these readings for each machine, this one first, and the same database warning.

Values refresh every 5 seconds while the page or one of these lists is on screen, and machines are
not asked otherwise.

Disk space is for the drive that holds the machine's T3 home, where its worktrees live. Windows
machines show no load average or swap. A machine running an older T3.CodeShip shows only CPU
and memory until it is updated. On mobile too, a value turns amber at 80% and red at 90%, and an
offline machine shows when it was last seen and a button to reconnect it.
