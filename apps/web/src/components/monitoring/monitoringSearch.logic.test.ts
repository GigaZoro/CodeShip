import { describe, expect, it } from "vite-plus/test";

import { parseMonitoringSearch } from "./monitoringSearch.logic";

describe("parseMonitoringSearch", () => {
  it("keeps the overview's period and filters, the chats without a model included", () => {
    const search = {
      days: 7,
      project: "environment:project",
      kind: "scheduled",
      model: "",
      finding: "retries",
    };

    expect(parseMonitoringSearch(search)).toEqual(search);
  });

  it("drops what the overview cannot show", () => {
    const search = { days: 30, project: "", kind: "robot", model: 4, finding: "unknown" };

    expect(parseMonitoringSearch(search)).toEqual({});
  });
});
