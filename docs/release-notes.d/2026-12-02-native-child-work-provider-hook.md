## 2026-12-02 — Native subagent work reads through the provider

- Opening a provider-native subagent's work no longer depends on the provider's name in shared server code. The provider instance declares how its records are read, and the server asks the instance.
- Added a twin-provider test helper so tests can prove a renamed copy of a provider behaves like the original.
