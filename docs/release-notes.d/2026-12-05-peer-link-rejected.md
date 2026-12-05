## 2026-12-05 — A linked machine that refuses its link now shows as needing a new link

- When a linked environment answers 401 (for example after it revoked the link or restarted its sessions), the link is listed as failing with "Link it again with a new pairing code" instead of reachable, and linking that machine again from the link card or `t3_environment_link` starts pairing without unlinking it first.
- The linked machine now logs why it rejected a link's session token (revoked, unknown or bad signature, with the session id only).
