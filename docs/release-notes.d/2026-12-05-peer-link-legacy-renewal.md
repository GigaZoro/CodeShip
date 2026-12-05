## 2026-12-05 — Linked environments made before v2026.1202.4 work again

- Links between machines made before v2026.1202.4 stopped working with "no longer accepts this link. It may have been revoked there", although nothing was revoked. Once both machines run this release, such a link renews itself and keeps working, including a link already shown as rejected. A link the other machine really revoked still asks you to link again, and a link that cannot renew now says so with the code `peer_link_format_outdated`.
