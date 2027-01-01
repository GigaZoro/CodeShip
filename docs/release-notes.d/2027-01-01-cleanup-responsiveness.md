## 2027-01-01 — Keep chats responsive during folder cleanup

- Removing large checkouts and scratch folders no longer ties up the server threads that check provider connections and start commands. Windows cleanup can finish an interrupted removal on the next sweep and leaves a replacement checkout alone.
