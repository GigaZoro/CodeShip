## 2026-12-24 — macOS releases sign where a Mac is free

- A macOS release failed after its app was already built if the build ran on GitHub's macOS 15 image, because the app could then be signed only on an Intel image that seldom has a free Mac. New apps are now always signed on the image that usually has one, and the other is asked only if that fails.
