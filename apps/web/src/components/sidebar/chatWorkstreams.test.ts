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
    const targets = workstreamIssueTargets(rows);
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
      const groups = groupChatWorkstreams(list, labels, true);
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
    const groups = groupChatWorkstreams([child, root], new Map(), true);
    expect(groups).toMatchObject([{ label: "Landing", reviews: 1, landing: 1 }]);
    expect(groups[0]?.threads).toEqual([root, child]);
    expect(groupChatWorkstreams([child, root], new Map(), false)).toHaveLength(2);
  });

  it("limits distinct reads and never sends an unlinked key to a tracker", () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({
      ...chat(String(i)),
      workKey: "AB#" + (i + 1),
      issues: [link("org/project", String(i + 1))],
    }));
    expect(workstreamIssueTargets([...rows, ...rows]).size).toBe(32);
    expect(workstreamIssueTargets([{ ...chat("unlinked"), issues: [] }]).size).toBe(0);
    expect(groupChatWorkstreams(rows, new Map(), true).flatMap((g) => g.threads)).toHaveLength(80);
  });

  it("keeps conflicting stream labels unresolved and honors an explicit stream over a generic lane", () => {
    const thread = chat("one");
    const [key] = workstreamIssueTargets([thread]).keys();
    const label = (labels: string[]) =>
      groupChatWorkstreams([thread], new Map([[key!, labels]]), true)[0]?.label;
    expect(label(["Delivery-Speed", "Token-Optimization"])).toBe("Unclassified");
    expect(label(["Lane G", "Workstream: Release engineering"])).toBe("Release engineering");
    expect(label(["Delivery-Speed", "Lane G"])).toBe("Delivery speed");
  });
});
