import { describe, expect, it } from "vite-plus/test";

import { validateArtifactsSearch } from "./artifactsSearch";

describe("validateArtifactsSearch", () => {
  it("keeps a valid machine and page", () => {
    expect(validateArtifactsSearch({ environmentId: "desk", page: "page-1" })).toEqual({
      environmentId: "desk",
      page: "page-1",
    });
  });

  it.each([
    { name: "blank", page: " " },
    { name: "oversized", page: "x".repeat(257) },
    { name: "non-string", page: 7 },
  ])("drops a $name page instead of passing it to the asset decoder", ({ page }) => {
    expect(validateArtifactsSearch({ environmentId: "desk", page })).toStrictEqual({
      environmentId: "desk",
      page: undefined,
    });
  });

  it("trims a padded page the way the asset decoder does", () => {
    expect(validateArtifactsSearch({ environmentId: "desk", page: " page-1 " })).toEqual({
      environmentId: "desk",
      page: "page-1",
    });
  });

  it("drops a blank machine", () => {
    expect(validateArtifactsSearch({ environmentId: "  ", page: "page-1" })).toStrictEqual({
      environmentId: undefined,
      page: "page-1",
    });
  });
});
