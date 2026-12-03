## 2026-12-03 — Machine implementation budgets in shadow mode

- Servers report how many implementation seats local memory and CPU support. Operators can override the limit, including setting it to zero.
- Admission logs compare the current cap with local seat availability and the repository's landing buffer before operators enable enforcement.
