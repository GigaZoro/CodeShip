## 2026-12-15 — Landing tests that lose a push's answer no longer hang on some commit ids

- Maintainers: The test helper that drops one answer from origin found the end of origin's list of refs by looking for the text 0000. A commit id that held those digits ended the list early, so every push through the helper hung until its time limit, and a landing test failed after about 12 minutes once in a few hundred runs. The helper now reads the list packet by packet, and a test pushes through it while origin lists such a commit.
