import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  groupChatWorkstreams,
  workstreamIssueTargets,
} from "@t3tools/client-runtime/chat-workstreams";
import { makeThreadFixture } from "../../test-fixtures";
import { sidebarWorkstreamRows } from "./sidebarChatFamilyFilter";

const link = (scope: string, key = "123"): ThreadIssueLink => ({
  tracker: IssueTrackerKind.make("azure-devops"),
  host: "dev.azure.com",
  scope,
  key,
  source: "agent",
  projectId: ProjectId.make("repo"),
  url: "https://dev.azure.com/" + scope + "/_workitems/edit/" + key,
  linkedAt: "2026-12-01T00:00:00.000Z",
  title: "Work",
  displayKey: "AB#" + key,
});
const chat = (id: string, env = "local") => ({
  ...presentThreadShell(EnvironmentId.make(env), makeThreadFixture().source),
  id: ThreadId.make(id),
  environmentId: EnvironmentId.make(env),
  workKey: "AB#123",
  issues: [link("org/project")],
});

describe("active workstreams", () => {
  it("isolates issue labels by machine and scope, and never picks the first of conflicting links", () => {
    const local = chat("one");
    const remote = chat("one", "remote");
    const other = { ...chat("other"), issues: [link("other/project")] };
    const conflict = { ...chat("conflict"), issues: [...local.issues, ...other.issues] };
    const rows = [local, remote, other, conflict];
    const { targets } = workstreamIssueTargets(rows);
    expect(targets.size).toBe(3);
    const labels = new Map(
      [...targets].map(([key, { environmentId, link }]) => [
        key,
        [
          environmentId === remote.environmentId
            ? "Token-Optimization"
            : link.scope === "org/project"
              ? "Delivery-Speed"
              : "Lane G",
        ],
      ]),
    );
    for (const list of [rows, rows.toReversed()]) {
      const groups = groupChatWorkstreams(sidebarWorkstreamRows(list, true).rows, labels);
      expect(groups.find((g) => g.label === "Delivery speed")?.threads).toEqual([local]);
      expect(groups.find((g) => g.label === "Token optimization")?.threads).toEqual([remote]);
      expect(groups.find((g) => g.label === "Lane G")?.threads).toEqual([other]);
      expect(groups.find((g) => g.label === "Unclassified")?.threads).toEqual([conflict]);
    }
  });

  it("preserves the nested family when a child's stage differs and keeps every row when labels are missing", () => {
    const root = { ...chat("owner"), kind: "landing" as const };
    const child = {
      ...chat("review"),
      kind: "review" as const,
      launchedFrom: { threadId: root.id },
    };
    const groups = groupChatWorkstreams(sidebarWorkstreamRows([child, root], true).rows, new Map());
    expect(groups).toMatchObject([{ label: "Landing", reviews: 1, landing: 1 }]);
    expect(groups[0]?.threads).toEqual([root, child]);
    expect(
      groupChatWorkstreams(sidebarWorkstreamRows([child, root], false).rows, new Map()),
    ).toHaveLength(2);
  });

  it("reserves reads for the roots even with more than 32 linked children ahead of them", () => {
    const root = chat("owner");
    const peer = { ...chat("peer"), workKey: "AB#456", issues: [link("org/project", "456")] };
    const children = Array.from({ length: 40 }, (_, i) => ({
      ...chat(String(i)),
      workKey: "AB#" + (i + 1),
      issues: [link("org/project", String(i + 1))],
      launchedFrom: { threadId: root.id },
    }));
    for (const list of [
      [...children, root, peer],
      [root, peer, ...children],
    ]) {
      const { roots, rows } = sidebarWorkstreamRows(list, true);
      const { targets, limited } = workstreamIssueTargets(roots);
      expect(limited).toBe(false);
      expect([...targets.values()].map(({ link }) => link.key)).toEqual(["123", "456"]);
      const labels = new Map([...targets.keys()].map((key) => [key, ["Delivery-Speed"]]));
      const groups = groupChatWorkstreams(rows, labels);
      expect(groups.map((group) => group.label)).toEqual(["Delivery speed"]);
      expect(groups[0]?.threads).toHaveLength(list.length);
    }
  });

  it("limits distinct reads and never sends an unlinked key to a tracker", () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({
      ...chat(String(i)),
      workKey: "AB#" + (i + 1),
      issues: [link("org/project", String(i + 1))],
    }));
    const { targets, limited } = workstreamIssueTargets([...rows, ...rows]);
    expect(targets.size).toBe(32);
    expect(limited).toBe(true);
    expect([...targets.keys()]).toEqual([
      ...workstreamIssueTargets(rows.toReversed()).targets.keys(),
    ]);
    expect(workstreamIssueTargets([{ ...chat("unlinked"), issues: [] }]).targets.size).toBe(0);
    expect(
      groupChatWorkstreams(sidebarWorkstreamRows(rows, true).rows, new Map()).flatMap(
        (g) => g.threads,
      ),
    ).toHaveLength(80);
  });

  it("uses one group for a built-in workstream and an issue naming the same stream", () => {
    const root = chat("issue");
    const landing = { ...chat("landing"), kind: "landing" as const, issues: [] };
    const [key] = workstreamIssueTargets([root]).targets.keys();
    const labels = new Map([[key!, ["Workstream: Landing"]]]);
    expect(
      groupChatWorkstreams(sidebarWorkstreamRows([root, landing], true).rows, labels),
    ).toHaveLength(1);
  });

  it("uses only a matching link and keeps unlinked scheduled work accessible", () => {
    const first = link("org/project", "456");
    const second = link("org/project");
    const linked = { ...chat("linked"), issues: [first, second] };
    const missing = { ...chat("missing"), issues: [first] };
    const scheduled = { ...chat("scheduled"), workKey: "process:weekly", issues: [] };
    const rows = [missing, scheduled, linked];
    const { targets } = workstreamIssueTargets(rows);
    expect([...targets.values()].map(({ link }) => link)).toEqual([second]);
    const labels = new Map([...targets.keys()].map((key) => [key, ["Lane G"]]));
    expect(groupChatWorkstreams(sidebarWorkstreamRows(rows, true).rows, labels)).toMatchObject([
      { label: "Scheduled work", threads: [scheduled] },
      { label: "Lane G", threads: [linked] },
      { label: "Unclassified", threads: [missing] },
    ]);
  });

  it("keeps conflicting stream labels unresolved and honors an explicit stream over a generic lane", () => {
    const thread = chat("one");
    const [key] = workstreamIssueTargets([thread]).targets.keys();
    const label = (labels: string[]) =>
      groupChatWorkstreams([{ thread, depth: 0 }], new Map([[key!, labels]]))[0]?.label;
    expect(label(["Delivery-Speed", "Token-Optimization"])).toBe("Unclassified");
    expect(label(["Lane G", "Workstream: Release engineering"])).toBe("Release engineering");
    expect(label(["Delivery-Speed", "Lane G"])).toBe("Delivery speed");
  });
});
