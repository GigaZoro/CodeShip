import { describe, expect, it } from "vite-plus/test";

import {
  delegatedRoleTag,
  isNonImplementationDelegatedRole,
  isNonImplementationTag,
} from "./repoCap.ts";

describe("delegated roles and the repository slot", () => {
  it.each(["review", "research", "design", "test", "general"] as const)(
    "takes no slot for an explicit %s delegate, and tags it so",
    (role) => {
      expect(isNonImplementationDelegatedRole(role)).toBe(true);
      expect(isNonImplementationTag(delegatedRoleTag(role))).toBe(true);
    },
  );

  it("keeps a slot for an implementation delegate and one whose role was left out", () => {
    expect(isNonImplementationDelegatedRole("implementation")).toBe(false);
    expect(isNonImplementationDelegatedRole(undefined)).toBe(false);
  });

  it("tags a passive role with its intent and the others with their role", () => {
    expect(delegatedRoleTag("review")).toBe("review");
    expect(delegatedRoleTag("test")).toBe("delegate:test");
    expect(delegatedRoleTag("general")).toBe("delegate:general");
  });

  it("reads tags without regard to case or surrounding space", () => {
    expect(isNonImplementationTag(" Research ")).toBe(true);
    expect(isNonImplementationTag("Delegate:General")).toBe(true);
    expect(isNonImplementationTag("AB#8711")).toBe(false);
  });
});
