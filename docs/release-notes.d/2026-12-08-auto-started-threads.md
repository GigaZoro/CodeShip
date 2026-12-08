## 2026-12-08 — Keep and toggle Auto on started chats, with cross-provider failover

- **Auto** now stays active after a chat starts and can be turned on or off at any time on an already-started chat (web, desktop, and mobile) whenever provider handoff is supported.
- When a started **Auto** chat hits a usage limit and every account of its current provider is out of plan allowance, T3.CodeShip automatically switches it to another Auto-eligible model or provider with subscription plan allowance (never pay-per-use API credits) and continues where it left off, handing off conversation context when crossing providers.
- Sending a follow-up message on a started **Auto** chat keeps the current provider while it has plan room and automatically re-routes via quota-aware Auto if its current provider is limited or unavailable.
