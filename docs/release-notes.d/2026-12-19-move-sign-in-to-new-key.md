## 2026-12-19 — An environment can move a paired device's sign-in to a new key

- A device paired with an environment can now move its sign-in to a new key, without pairing again, by proving in one request that it holds both its current key and the new one. The sign-in on the old key stops working at once, and the device keeps its name and access in Machines & access. This lets a later update keep the desktop app's key somewhere safer without signing it out of your environments; an environment without this update refuses the move and the device keeps its current sign-in.
