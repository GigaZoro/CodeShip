## 2026-12-23 — Auto spends the Claude account that resets first

- With several accounts of one provider, Auto now starts new chats on the account whose weekly allowance resets soonest. Before, it could run on an account with five days left while another account's unused allowance was about to expire.
- Auto can now compare Claude accounts signed in with a setup token on plans that have only a weekly limit. It was waiting for a five-hour reading those plans never send, so it treated every such account as unknown and simply took turns between them.
- Among accounts of one provider, one that has been idle for days is no longer passed over because its last reading is old.
- When an account's weekly allowance has reset while it was idle, Auto gives it the next chat to find out when the new week ends, unless another subscription is in the last 24 hours of its week. Before, that whole week could pass unused.
- Between providers, Auto compares the usage left across all of a provider's accounts, including used-up ones and those running on credits, so choosing the account that resets first does not change how much work each provider gets.
- An account where Auto's last chat failed, or that refused to start one, gets no priority for its week until a chat Auto starts there works or an hour has passed, so one broken sign-in cannot take every new chat. When Auto takes turns between accounts because it does not know their usage, a refused chat now counts as that account's turn.
