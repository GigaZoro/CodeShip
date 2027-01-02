## 2027-01-02 — Hidden models stay out of Auto and delegations

- Built-in models hidden in **Settings → Providers & models → Available models** are now excluded from quota-aware Auto routing (new chats, scheduled tasks, delegated tasks, and usage-limit failovers) and from new delegation targets, while custom models remain eligible.
- Started Auto chats whose saved model is hidden upgrade to a visible version in the same model family when available, or stop with a message pointing to Settings; when every eligible model is hidden, Auto explains why instead of waiting on a hidden model's reset.
- A queued Auto message whose model you hide pauses when its turn comes. **Resume** lets Auto choose again. Chats where you picked the model yourself keep it.
- Settings on web, desktop, and mobile now state that hidden models are excluded from model pickers, Auto routing, and new delegation targets.
