import { describe, expect, it } from "vite-plus/test";

import { resolveThreadRowStatus, THREAD_ROW_STATUS_ICONS } from "./threadRowStatus";

const base = { goalActive: false, isWoke: false, isUnread: false, waitingOn: 0 } as const;

describe("resolveThreadRowStatus on an unreachable machine", () => {
  it.each([
    ["working", "offline", "Offline · Working"],
    ["approval", "reconnecting", "Reconnecting · Approval"],
    ["input", "error", "Can't connect · Question"],
  ] as const)("shows %s on a %s machine as last known", (status, machine, label) => {
    expect(resolveThreadRowStatus({ ...base, status, machine })).toMatchObject({
      label,
      icon: "offline",
      lastKnown: { label: expect.stringContaining("last known status") },
    });
  });

  it("leaves the machine state to the incident row that names it", () => {
    expect(
      resolveThreadRowStatus({
        ...base,
        status: "working",
        machine: "offline",
        machineNamedByIncident: true,
      }),
    ).toMatchObject({
      label: "Working",
      icon: "offline",
      lastKnown: { label: "Offline, last known status: Working" },
    });
  });

  it.each([
    ["working", "live"],
    ["working", "connecting"],
    ["failed", "offline"],
  ] as const)("keeps %s as it is on a %s machine", (status, machine) => {
    expect(resolveThreadRowStatus({ ...base, status, machine })).toEqual(
      resolveThreadRowStatus({ ...base, status }),
    );
  });
});

it("shows worktree setup as Setting up, even on an active goal", () => {
  expect(
    resolveThreadRowStatus({ ...base, status: "working", settingUp: true, goalActive: true }),
  ).toMatchObject({ label: "Setting up", icon: "working" });
});

describe("resolveThreadRowStatus while waiting", () => {
  it("names how much work the run waits on", () => {
    expect(
      [0, 2].map(
        (waitingOn) => resolveThreadRowStatus({ ...base, status: "waiting", waitingOn })?.label,
      ),
    ).toEqual(["Waiting", "Waiting on 2"]);
  });
});

describe("thread row status glyphs", () => {
  it("gives every status its own glyph so greyscale and forced colours tell them apart", () => {
    const glyphs = Object.values(THREAD_ROW_STATUS_ICONS);
    expect(new Set(glyphs).size).toBe(glyphs.length);
    const iconFor = (
      status: Parameters<typeof resolveThreadRowStatus>[0]["status"],
      goalActive = false,
    ) => resolveThreadRowStatus({ ...base, status, goalActive })?.icon;
    expect(iconFor("limited")).toBe("limited");
    expect(iconFor("working", true)).toBe("goal");
  });
});
