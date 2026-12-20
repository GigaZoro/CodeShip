## 2026-12-11 — Keep completed Claude work when a grant reaches its limit

- CodeShip keeps a successful answer and blocks the next call at the grant limit. Background requests and credit checks with missing prices are priced again when rates return. Missing token counts still stop the account.
- Usage now counts reported tokens as soon as a background request or credit check finishes, even when the request fails. Correcting a grant date preserves token counts that are still waiting for prices.
