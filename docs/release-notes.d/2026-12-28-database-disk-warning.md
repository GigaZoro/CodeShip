## 2026-12-28 — A warning before the database fills the disk

- When a machine's database grows fast enough to fill its disk within 7 days, web and desktop now show one notice with the database size, its growth a day and the days left. Before, only the server log said so. Machines and Settings show the same warning, also on mobile, until the growth slows down.
- While a machine has less free disk space than its low-disk limit, the database returns freed space up to 8 times faster, in short steps so chats stay responsive. It goes back to the normal pace above the limit.
