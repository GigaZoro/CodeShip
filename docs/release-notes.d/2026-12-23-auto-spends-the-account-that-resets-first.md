## 2026-12-23 — Auto spends the Claude account that resets first

- With several accounts of one provider, Auto now starts new chats on the account whose weekly allowance resets soonest. Before, it could run on an account with five days left while another account's unused allowance was about to expire.
- Auto can now compare Claude accounts signed in with a setup token on plans that have only a weekly limit. It was waiting for a five-hour reading those plans never send, so it treated every such account as unknown and simply took turns between them.
- An account that has been idle for days is no longer passed over because its last reading is old.
- Between providers, Auto compares the usage left across all of a provider's accounts, so choosing the account that resets first does not change how much work each provider gets.
