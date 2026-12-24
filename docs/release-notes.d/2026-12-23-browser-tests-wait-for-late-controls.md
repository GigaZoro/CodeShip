## 2026-12-23 — A slow Windows runner no longer fails the Monitoring fix chat test

- One test pressed "Not a fix" as soon as the list of fix chats showed. That button appears only once the app knows what you may do, which can take a moment longer, so on a busy test machine the test failed and turned `main` red. It now waits for the button, and so do the other tests that read a control this way. A new check keeps tests from reading a control before it is there.
