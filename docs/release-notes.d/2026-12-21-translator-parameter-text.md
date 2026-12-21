## 2026-12-21 — Ukrainian for labels built by shared helpers

- 57 labels that shared helpers build now show in Ukrainian instead of English. They include idle terminal tab names ("Термінал 2"), side chat and subagent status, attachment and context chip labels, review diff line ranges, project removal prompts, organization policy notices, and thread feedback toasts. The translation check now uses TypeScript's type checker to read text passed to helper parameters and members typed as the translator, including imported interfaces, workspace exports, and callbacks, so this cannot recur unseen.
