## 2026-12-24 — When a macOS release asks the second signing image

- This corrects the note "macOS releases sign where a Mac is free". A release asks the second Intel image to sign its app only when the first has no free Mac, and only while that release is still the newest. If the first image has a Mac and signing fails there, the app is built again and goes back to the same image.
