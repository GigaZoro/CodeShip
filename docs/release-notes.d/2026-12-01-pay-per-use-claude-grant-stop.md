## 2026-12-01 — Pay-per-use Claude accounts stop at their free grant

- CodeShip now stops a pay-per-use Claude account once its estimated spend this cycle reaches its grant less a 10% safety margin, even while Anthropic still accepts calls. Nothing more is routed to it until the next cycle. Usage → API credits and agents' usage readout show **Grant used: stopped by CodeShip**. Spend that cannot be fully priced, or history that cannot be read or is shared with another account, counts as spent. Raising the grant lifts the stop once the estimate is back under it.
- If Anthropic reports a payment or charge for an account (anything other than "credit balance is too low"), CodeShip disables that account and shows why. Turn off automatic reload in Anthropic Console billing, enable the account again, then use **Check API credit** to lift the stop.
- **Check API credit** does not run on an account stopped at its grant.
