## 2026-12-11 — Loop guard distinguishes tool inputs

- The run loop guard counts failures separately for different tool inputs, such as searches in different folders or lookups for different issues. It can still stop a run that alternates between the same failed calls or repeatedly fails when the provider omits the input.
