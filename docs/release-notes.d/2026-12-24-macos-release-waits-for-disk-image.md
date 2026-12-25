## 2026-12-24 — macOS releases wait for a busy disk image

- Packaging the macOS app failed if macOS still held the new disk image open 12 seconds after the first try to eject it, and the release then built the whole app again on another Mac. Packaging now keeps trying for almost three minutes.
