## 2027-01-02 — A typed secret is saved exactly as you typed it

- A password or token you type into an agent's secret card keeps its spaces at the start and end. CodeShip used to remove them, so a service could refuse the saved password.
- A value of only spaces is still refused. Shown values, such as an email, still lose stray spaces.
