## 2026-12-15 — Release checkouts after idle dependency cleanup

- CodeShip can release a finished checkout after idle cleanup removes all its
  dependency folders. It still verifies the setup marker and environment links
  at the original commit. A partial installation or changed setup keeps the checkout.
