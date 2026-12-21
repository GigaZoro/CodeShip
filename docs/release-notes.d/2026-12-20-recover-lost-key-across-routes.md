## 2026-12-20 — Recover lost proof keys across legacy direct routes and same-port Tailscale Serve

- Direct sign-ins saved before proof-key thumbprints were recorded now detect a lost device key from the token's own `jkt` claim and update sibling encrypted and Tailscale MagicDNS routes when pairing again, even when another saved route returns an expired credential refusal first.
- Hosts using Tailscale Serve on the same port as the server no longer advertise plain HTTP tailnet IP routes that fail against the HTTPS Serve listener.
