## 2026-12-24 — When a macOS release asks the second signing image

- This corrects the note "macOS releases sign where a Mac is free". An app that is already built can be signed on either Intel image, and that was so before the change as well. What changed is the first request for a new app: it now always goes to the image that usually has a free Mac. If that image has none, the same release run asks both images, but only while its release is the newest and within three hours of the start of that run. If signing itself fails, the app is built again and goes back to the first image.
