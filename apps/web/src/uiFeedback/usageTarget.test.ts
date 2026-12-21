import { describe, expect, it } from "vite-plus/test";

import { commandUsageKey, parseCommandUsageKey } from "./usageTarget";

describe("command usage keys", () => {
  it("keys a command by its source and id, and reads both back", () => {
    const key = commandUsageKey("sidebar.toggle", "keybinding");

    expect([key, parseCommandUsageKey(key)]).toEqual([
      "cmd:keybinding:sidebar.toggle",
      { source: "keybinding", command: "sidebar.toggle" },
    ]);
  });

  it("counts every project script as one command, so a script id never reaches the counters", () => {
    expect(commandUsageKey("script.deploy-prod.run", "palette")).toBe("cmd:palette:script.run");
  });

  it("keeps a palette action's colon inside the command", () => {
    expect(parseCommandUsageKey(commandUsageKey("action:new-thread", "palette"))).toEqual({
      source: "palette",
      command: "action:new-thread",
    });
  });

  it("reads no command from a click key or an unknown source", () => {
    expect([
      parseCommandUsageKey("nav:usage"),
      parseCommandUsageKey("cmd:click:sidebar.toggle"),
    ]).toEqual([null, null]);
  });
});
