## 2026-12-15 — Release checkouts after idle dependency cleanup

- CodeShip can release a finished checkout after idle cleanup removes all its
  dependency folders, including after a commit or a build. A partial install,
  changed setup marker or unverified cache backup keeps the checkout.
