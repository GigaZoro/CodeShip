## 2026-12-18 — Claude custom models get their own Ultracode and Fast mode in every check

- For a Claude custom model, CodeShip now checks the settings Claude Code will actually start with: the model's own Ultracode and Fast mode laid over the instance's launch `--settings`. It previously checked the launch values alone, so it could judge those settings valid, or pick up their environment, when the chat's model said otherwise.
- A restricted review now refuses a custom model with Ultracode on before Claude starts, as it already did for built-in models. A model change made while a restricted review runs waits for its next turn, which checks it first, instead of switching the running review.
