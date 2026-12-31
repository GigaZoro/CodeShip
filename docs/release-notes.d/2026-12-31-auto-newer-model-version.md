## 2026-12-31 — Chats on Auto keep working when their model gets a newer version

- A chat on Auto that was saved on an older version of a model takes your next message, and the results of finished background work, on the first try. It stays on the same account and moves to the version Auto offers there. If only another of your accounts for the same provider can go on with it, the chat continues on that one and keeps its effort.
- A chat that a usage limit moves to another account's version of the same model keeps the effort you chose, and Auto goes by the models an account offers in the chat's own folder.
- When Auto cannot continue a chat, it now says why, such as a model it does not offer on that account, an account that is out of usage or one that is not signed in, instead of always blaming funding.
- Choosing a model that Auto could never use for a started chat is refused right away with the reason, instead of failing on your next message. A model you choose without Auto is never changed.
- When the chat's account still has models for Auto but no account of that provider has one that can continue it, such as no version of its model or none with the options you chose, the chat tells you so and asks you to choose, instead of quietly going on with a different model.
