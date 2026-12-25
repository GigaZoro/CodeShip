## 2026-12-24 — The tests for waking a chat no longer hang

- About one run in ten of the tests that check how a scheduled wake finds its chat hung for four minutes and failed, so a landing could fail hours in over a change that had nothing to do with it. These tests started real commands with the test's own date and watched them with today's, so every command was stopped as overdue while it was still writing files. Commands are now started and watched on the same clock, and each test checks that its command ended normally.
