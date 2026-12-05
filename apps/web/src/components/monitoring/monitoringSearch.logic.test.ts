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

  it("keeps identifiers whole, however long", () => {
    const long = "x".repeat(600);
    const search = {
      environment: `environment-${long}`,
      thread: `thread-${long}`,
      project: `environment:${long}`,
      model: `${long}-large`,
    };

    expect(parseMonitoringSearch(search)).toEqual(search);
  });

  it("drops a chat address whose ids name nothing", () => {
    expect(parseMonitoringSearch({ environment: " ", thread: "\t" })).toEqual({});
  });

  it("drops what the overview cannot show", () => {
    const search = { days: 30, project: "", kind: "robot", model: 4, finding: "unknown" };

    expect(parseMonitoringSearch(search)).toEqual({});
  });
});
