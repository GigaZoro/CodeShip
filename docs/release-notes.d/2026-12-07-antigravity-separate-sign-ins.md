## 2026-12-07 — Antigravity accounts sign in and stay separate again

- Signing in to Antigravity works again with Google's runtime 1.5.25. It failed with "Could not save the Antigravity sign-in" because that runtime put the sign-in in the system keychain instead of the account's own folder.
- Each Antigravity account uses its own Google account again. With 1.5.25 on a Mac, every account could run as the one in the keychain. Accounts signed in before that update carry over, so you don't need to sign in again.
- If a sign-in still can't be saved, the message says whether to update or to check disk space and permissions, and the server log has the reason.
- Signing out of an Antigravity account also removes the sign-in an earlier runtime saved.
- On macOS and Linux, an Antigravity update that is found to share one sign-in between accounts is not installed.
