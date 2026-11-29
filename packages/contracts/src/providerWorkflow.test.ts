import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProviderWorkflowRequirements } from "./providerWorkflow.ts";

const decode = Schema.decodeUnknownSync(ProviderWorkflowRequirements);

describe("ProviderWorkflowRequirements contract", () => {
  it("decodes adaptive multi-provider brainstorm requirements with arbitrary drivers and inline synthesis", () => {
    const parsed = decode({
      version: 1,
      workflowKind: "brainstorm",
      desiredDistinctProviders: 3,
      stages: [
        {
          id: "ideas",
          kind: "ideas",
          minParticipants: 1,
          distinctProviders: true,
          participants: [
            {
              id: "ideas-neon",
              role: "ideator",
              target: {
                kind: "named",
                driver: ProviderDriverKind.make("antigravity"),
                model: "gemini-4-neon",
                effort: "xhigh",
              },
              fallback: { allowDropParticipant: true, allowSameProviderFallback: false },
              separateRun: true,
            },
            {
              id: "ideas-opus",
              role: "ideator",
              target: {
                kind: "named",
                driver: ProviderDriverKind.make("claudeAgent"),
                model: "claude-opus-5-5",
                effort: "max",
              },
              fallback: { allowDropParticipant: true, allowSameProviderFallback: false },
              separateRun: true,
            },
            {
              id: "ideas-custom",
              role: "ideator",
              target: {
                kind: "named",
                driver: ProviderDriverKind.make("acme-custom-driver"),
                instanceId: ProviderInstanceId.make("acme_1"),
                model: "acme-frontier",
              },
              fallback: { allowDropParticipant: true, allowSameProviderFallback: false },
              separateRun: true,
            },
          ],
        },
        {
          id: "synthesis",
          kind: "synthesis",
          minParticipants: 0,
          distinctProviders: false,
          participants: [
            {
              id: "synthesis-inline",
              role: "synthesizer",
              target: { kind: "any_compatible" },
              fallback: { allowDropParticipant: false, allowSameProviderFallback: true },
              separateRun: false,
            },
          ],
        },
      ],
    });

    expect(parsed.workflowKind).toBe("brainstorm");
    expect(parsed.stages).toHaveLength(2);
    expect(parsed.stages[1]?.participants[0]?.separateRun).toBe(false);
  });

  it("decodes independent-review requirements with excluded author drivers and fallback targets", () => {
    const parsed = decode({
      version: 1,
      workflowKind: "independent-review",
      completedStageIds: [],
      stages: [
        {
          id: "review",
          kind: "review",
          minParticipants: 1,
          distinctProviders: true,
          distinctFromDrivers: [ProviderDriverKind.make("claudeAgent")],
          participants: [
            {
              id: "reviewer-1",
              role: "reviewer",
              target: {
                kind: "any_compatible",
                excludedDrivers: [ProviderDriverKind.make("claudeAgent")],
                effort: "xhigh",
              },
              fallback: {
                allowDropParticipant: false,
                allowSameProviderFallback: false,
                fallbackTargets: [
                  {
                    kind: "named",
                    driver: ProviderDriverKind.make("custom-reviewer"),
                  },
                ],
              },
              separateRun: true,
            },
          ],
        },
      ],
    });

    expect(parsed.stages[0]?.distinctFromDrivers).toEqual([ProviderDriverKind.make("claudeAgent")]);
  });

  it("rejects invalid version or negative minParticipants", () => {
    expect(() =>
      decode({
        version: 2,
        workflowKind: "brainstorm",
        stages: [],
      }),
    ).toThrow();

    expect(() =>
      decode({
        version: 1,
        workflowKind: "brainstorm",
        stages: [
          {
            id: "ideas",
            kind: "ideas",
            minParticipants: -1,
            distinctProviders: true,
            participants: [],
          },
        ],
      }),
    ).toThrow();
  });
});
