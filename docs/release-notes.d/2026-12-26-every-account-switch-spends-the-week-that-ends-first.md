## 2026-12-26 — Every account switch spends the week that ends first

- When a chat hits its usage limit, a scheduled task finds its account used up, or an agent starts a child task on a provider, CodeShip now picks the account whose weekly allowance resets soonest, however far off that reset is. Before, it looked at the reset only in its last 24 hours and otherwise took the account with the most usage left, so an account with five days left could be used while another account's week was about to end.
- Scheduled tasks, limited chats, new chats and the account shown in **Usage → Limits** now follow one order. Scheduled tasks used to weigh usage left against the time to the reset, and accounts with API credits changed the order again.
- Between accounts, plan usage now always goes before included API credits, even when the credits expire first. Accounts near a limit still go last, but a weekly limit stops counting in the last 24 hours of that week.
- An account whose sign-in has expired, or one you keep for chats you send yourself, is no longer named in **Usage → Limits** as the account a limited chat moves to, and CodeShip no longer picks an account with an expired sign-in.
- A task that names a provider's API account now runs on a plan account whenever any plan's usage would be lost before the API credits.
