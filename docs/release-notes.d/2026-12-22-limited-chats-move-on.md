## 2026-12-22 — A chat stopped by a usage limit moves to an account that can run it

- A chat that hit its usage limit now moves to another of your accounts when that account's plan is only known per project folder, as with Codex workspace accounts. It used to wait for its reset, sometimes for days, with a free account next to it.
- An Auto chat with messages waiting behind the stopped turn now moves too. Every move was refused while anything was queued.
- Queued messages and background results no longer wait days behind a turn that nothing can continue yet. They start on an account with room, the chat's own included once it can run again, and still wait when the stopped turn itself can go on now or within minutes. With account switching off, they start on the chat's own account once it can run again, after the stopped turn's own resume.
- Switching a limited chat to another account clears its old "resumes at" state, so it no longer shows a wait it left behind. Switching back brings the automatic resume back, unless you had cancelled it.
- The limit notice now says why a chat is waiting: switching is off, the chat is pinned to its provider, every other account is limited too, an account's plan could not be confirmed, or there is no other account.
