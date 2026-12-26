## 2026-12-26 — Every account switch spends the week that ends first

- When a chat hits its usage limit, a scheduled task finds its account used up, or an agent starts a child task on a provider, CodeShip now picks the account whose weekly allowance resets soonest, however far off that reset is. Before, it looked at the reset only in its last 24 hours and otherwise took the account with the most usage left, so an account with five days left could be used while another account's week was about to end.
- Scheduled tasks, limited chats, new chats and the account shown in **Usage → Limits** now follow one order. Scheduled tasks used to weigh usage left against the time to the reset, and accounts with API credits changed the order again.
- Between accounts, plan usage now always goes before included API credits, even when the credits expire first. Accounts near their limit still go last until the last 24 hours of their week.
