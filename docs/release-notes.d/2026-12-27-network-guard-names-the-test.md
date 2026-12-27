## 2026-12-27 — A test that reaches the internet is named correctly

- CodeShip's server tests fail when they try to reach the internet. When one test failed because of a connection opened before it, a connection from its own cleanup was blamed on the next test, and a file whose setup failed was told that a test had run. Both messages now name the right place.
