import { describe, expect, it, vi } from "vite-plus/test";

import { createLocalApi } from "./localApi";

vi.mock("./confirmDialog", () => ({ requestConfirmDialog: () => undefined }));

describe("LocalApi", () => {
  it("fails closed in a browser when no themed host is available", async () => {
    await expect(createLocalApi().dialogs.confirm("Delete this thread?")).resolves.toBe(false);
  });
});
