import { describe, expect, it } from "vite-plus/test";

import { resolveFamilyFocus } from "./sidebarChatFamilyFilter";

const accessors = {
  keyOf: (thread: { key: string }) => thread.key,
  parentKeyOf: (thread: { parent: string | null }) => thread.parent,
};
const family = [
  { key: "root", parent: null },
  { key: "child", parent: "root" },
];

describe("resolveFamilyFocus", () => {
  it("stays ended when the focus chat comes back, until a new request", () => {
    const request = { focusKey: "child" };
    const shown = resolveFamilyFocus(request, null, family, accessors);
    expect(shown?.family?.rootKey).toBe("root");

    const ended = resolveFamilyFocus(request, shown, [family[0]!], accessors);
    expect(ended?.family).toBeNull();
    expect(resolveFamilyFocus(request, ended, family, accessors)?.family).toBeNull();

    const again = resolveFamilyFocus({ focusKey: "child" }, ended, family, accessors);
    expect(again?.family?.rootKey).toBe("root");
  });
});
