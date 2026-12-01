import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { quotaCoordinatorPeers, readQuotaCoordinatorBrief } from "./autoCoordinatorAccount.ts";

const provider = (
  instanceId: ProviderInstanceId,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-08T00:00:00.000Z",
  models: [{ slug: "gpt-6-astra", name: "Astra", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...overrides,
});

it("finds independent funded peer profiles for an Antigravity coordinator", () => {
  const driver = ProviderDriverKind.make("antigravity");
  const peers = ["opencode", "future-driver", "paid-driver"].map((kind) =>
    provider(ProviderInstanceId.make(kind), {
      driver: ProviderDriverKind.make(kind),
      auth: { status: "authenticated", funding: kind === "paid-driver" ? "metered" : "included" },
      models: [
        {
          slug: "native-model",
          name: "Native",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
    }),
  );
  const peerProfiles = quotaCoordinatorPeers({
    driver,
    projectId: ProjectId.make("project:auto"),
    providers: peers,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: Object.fromEntries(
        peers.map((peer) => [peer.instanceId, { driver: peer.driver, enabled: true }]),
      ),
    },
    orchestrationCapableInstanceIds: new Set(peers.map((peer) => peer.instanceId)),
    recordedLimits: new Map(),
    nowMs: Date.parse("2026-11-08T00:00:00Z"),
  });
  expect(peerProfiles.map((peer) => [peer.driver, peer.model])).toEqual([
    ["opencode", "native-model"],
    ["future-driver", "native-model"],
  ]);
});

const nativeProfiles = [
  ["antigravity", "gemini-4-neon", "thinking_level"],
  ["claudeAgent", "claude-opus-5-5", "effort"],
  ["codex", "gpt-6-astra", "reasoningEffort"],
] as const;

effectIt.effect.each(
  nativeProfiles.flatMap(([driver, model, effort]) =>
    [0, 1, 2].map((peerCount) => ({ driver, model, effort, peerCount })),
  ),
)(
  "$driver can request a fresh independent review with $peerCount eligible peers",
  ({ driver, model, effort, peerCount }) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:auto");
      const accounts = nativeProfiles.map(([kind, slug, id]) =>
        provider(ProviderInstanceId.make(kind), {
          driver: ProviderDriverKind.make(kind),
          auth: {
            status: "authenticated",
            funding: "included",
            ...(kind === "antigravity" ? {} : { fundingScope: "workspace" as const }),
          },
          models: [
            {
              slug,
              name: slug,
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id,
                    label: "Reasoning",
                    type: "select",
                    options: [{ id: "xhigh", label: "Extra High" }],
                  },
                ],
              },
            },
          ],
          supportedRuntimeModes: ["full-access"],
        }),
      );
      const own = accounts.find((p) => p.driver === driver)!;
      const peers = accounts.filter((p) => p !== own);
      const allowed = new Set(peers.slice(0, peerCount).map((p) => p.instanceId));
      const catalog = accounts.map((p) =>
        p === own || allowed.has(p.instanceId)
          ? p
          : { ...p, supportedRuntimeModes: ["approval-required" as const] },
      );
      const selection = {
        instanceId: own.instanceId,
        model,
        options: [{ id: effort, value: "xhigh" }],
      };
      const brief = yield* readQuotaCoordinatorBrief({
        driver: own.driver,
        selection,
        projectId,
        requesterThreadId: ThreadId.make("owner"),
        cwd: "/destination/worktree",
        runtimeMode: "full-access",
        registered: new Set(accounts.map((p) => p.instanceId)),
        routing: {
          quotaCandidateContext: (input) => {
            const eligible = catalog.filter(
              (p) => input.registered.has(p.instanceId) && input.acceptsAccount?.(p),
            );
            expect(input.cwd).toBe("/destination/worktree");
            expect(eligible.map((p) => p.instanceId)).toEqual([...allowed]);
            return Effect.succeed({
              projectId,
              providers: catalog,
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                providerInstances: Object.fromEntries(
                  accounts.map((p) => [p.instanceId, { driver: p.driver, enabled: true }]),
                ),
              },
              recordedLimits: new Map(),
              nowMs: Date.parse("2026-11-08T00:00:00Z"),
              selections: [],
              executableInstanceIds: new Set(eligible.map((p) => p.instanceId)),
              workspaceFundingByModel: new Map(
                eligible.map((p) => [
                  p.instanceId,
                  new Map([[p.models[0]!.slug, "included" as const]]),
                ]),
              ),
              mcpSignInsNeeded: new Map(),
            });
          },
        },
      });
      expect(brief).toContain("independent review");
      const targets = (brief ?? "")
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map(
          (l) =>
            JSON.parse(l) as {
              providerInstanceId: string;
              model: string;
              options: Record<string, string>;
            },
        );
      expect(targets).toEqual(
        peers.slice(0, peerCount).map((p) => ({
          providerInstanceId: p.instanceId,
          model: p.models[0]!.slug,
          options: { [p.models[0]!.capabilities!.optionDescriptors![0]!.id]: "xhigh" },
        })),
      );
      if (!peerCount) expect(brief).toContain("delegate a fresh review on this provider");
    }),
);
