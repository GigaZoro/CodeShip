## 2026-12-31 — Restricted reviewers receive whole files or fail at registration

- `read_material` on `/mcp/review-assignment` now declares Claude Code's 500,000-character MCP tool result ceiling (`_meta["anthropic/maxResultSizeChars"]`) so briefs and source files over 50 KB are delivered whole instead of being truncated to a preview the restricted reader cannot open.
- `t3_review_assignment` `register` and `bindReviewMaterial` now enforce the same 500,000-character JSON result ceiling and refuse oversized files naming the file and limit rather than recording a read receipt for truncated material.
