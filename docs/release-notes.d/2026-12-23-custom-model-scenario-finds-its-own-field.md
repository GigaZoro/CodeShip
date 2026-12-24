## 2026-12-23 — The daily app check for custom model names works again

- The daily run that drives the real app went red on its check that two quick custom model renames are both saved. The provider's own **Display name** field had gained a name for screen readers, so the check found two fields with that name. It now looks inside the model it is editing. Nothing in the app changed.
