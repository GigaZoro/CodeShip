import { ForwardCompatibleArray } from "@t3tools/contracts/baseSchemas";
import {
  AutomationRepair,
  type DetectedManualStep,
  type DetectedManualStepsResult,
} from "@t3tools/contracts/manualSteps";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderMcpServer } from "@t3tools/contracts/providerMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import { providerLoginExpiry } from "@t3tools/shared/providerLoginExpiry";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AccountRouting from "../orchestration-v2/AccountRouting.ts";
import * as ProviderMcp from "./ProviderMcp.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const MCP_LIST_CONCURRENCY = 4;

/**
 * The sign-ins one machine can see it needs, one step per provider instance, kind and MCP server.
 * A lapsed or ending login replaces the "signed out" step it causes, so one fix is one step.
 */
export function selectDetectedManualSteps(input: {
  readonly machine: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** MCP servers per provider instance, for the instances that could be listed. */
  readonly mcpServers: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ProviderMcpServer>>;
  /** Accounts ChatGPT's connected-app cap stopped, with no turn run on them since. */
  readonly appCapped: ReadonlySet<ProviderInstanceId>;
  readonly nowMs: number;
}): ReadonlyArray<DetectedManualStep> {
  const steps = new Map<string, DetectedManualStep>();
  const add = (step: Omit<DetectedManualStep, "id" | "machine">) => {
    const id = [step.kind, step.instanceId, step.serverName ?? ""].join(":");
    steps.set(id, { id, machine: input.machine, ...step });
  };
  for (const provider of input.providers) {
    if (!provider.enabled || !provider.installed || provider.availability === "unavailable") {
      continue;
    }
    const account = {
      instanceId: provider.instanceId,
      driver: provider.driver,
      ...(provider.displayName ? { accountName: provider.displayName } : {}),
    };
    const expiry = providerLoginExpiry(provider.auth.loginExpiresAt, input.nowMs);
    if (expiry?.state === "expired" || expiry?.state === "expiring") {
      add({
        ...account,
        kind: expiry.state === "expired" ? "login-expired" : "login-expiring",
        expiresAt: expiry.expiresAt,
      });
    } else if (provider.auth.status === "unauthenticated") {
      add({ ...account, kind: "signed-out" });
    } else if (input.appCapped.has(provider.instanceId)) {
      add({ ...account, kind: "connected-app-cap" });
    }
    for (const server of input.mcpServers.get(provider.instanceId) ?? []) {
      if (!ProviderMcp.needsMcpSignIn(server)) continue;
      add({
        ...account,
        kind: "mcp-needs-auth",
        serverName: server.name,
        ...(server.displayName ? { serverDisplayName: server.displayName } : {}),
      });
    }
  }
  return [...steps.values()];
}

const decodeRepairs = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ observations: ForwardCompatibleArray(AutomationRepair) })),
);

/** Chat Doctor atomically replaces the report beside the database it inspected. Absence is
 * normal on machines without the helper. A broken report must never mask login steps. */
export const readAutomationRepairs = Effect.fn("DetectedManualSteps.readAutomationRepairs")(
  function* (dbPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const file = dbPath + ".repairs.json";
    const stat = yield* fs.stat(file);
    if (stat.type !== "File" || stat.size > 2_000_000n) {
      return yield* Effect.logWarning("Ignoring invalid Chat Doctor report").pipe(Effect.as([]));
    }
    const report = yield* decodeRepairs(yield* fs.readFileString(file));
    return report.observations;
  },
  Effect.catch((error) =>
    error._tag === "PlatformError" && error.reason._tag === "NotFound"
      ? Effect.succeed([])
      : Effect.logWarning("Unable to read Chat Doctor report", { kind: error._tag }).pipe(
          Effect.as([]),
        ),
  ),
);

export class DetectedManualSteps extends Context.Service<
  DetectedManualSteps,
  {
    /** The sign-ins this machine needs, found from its own provider status; never reads ThreadPage. */
    readonly list: Effect.Effect<DetectedManualStepsResult>;
  }
>()("t3/provider/DetectedManualSteps") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const mcp = yield* ProviderMcp.ProviderMcp;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const routing = yield* AccountRouting.AccountRouting;

  const readMcpServers = (provider: ServerProvider) =>
    mcp
      .discover(provider.instanceId)
      .pipe(
        Effect.map(
          (listed) =>
            [
              provider.instanceId,
              Option.getOrElse(listed, () => [] as ReadonlyArray<ProviderMcpServer>),
            ] as const,
        ),
      );

  // Not cached: a client reads this right after a sign-in, and an older answer would still ask for
  // it. Each part is already in memory or cheap to read, and MCP lists keep their own cache.
  const list = Effect.gen(function* () {
    const providers = yield* registry.getProviders;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const machine = (yield* environment.getDescriptor).label;
    const mcpServers = new Map(
      yield* Effect.forEach(
        providers.filter((provider) => ProviderMcp.canListMcpServers(provider, nowMs)),
        readMcpServers,
        { concurrency: MCP_LIST_CONCURRENCY },
      ),
    );
    // The thread that hit the cap already says so; without the holds only this step is missing.
    const appCapped = yield* routing.holds.pipe(
      Effect.map(
        (holds) =>
          new Set(holds.filter((hold) => hold.appCap === true).map((hold) => hold.instanceId)),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Usage holds for manual steps unavailable", { cause }).pipe(
          Effect.as(new Set<ProviderInstanceId>()),
        ),
      ),
    );
    return {
      steps: selectDetectedManualSteps({ machine, providers, mcpServers, appCapped, nowMs }),
      checkedAt: DateTime.formatIso(yield* DateTime.now),
    } satisfies DetectedManualStepsResult;
  }).pipe(Effect.withSpan("DetectedManualSteps.detect"));

  return DetectedManualSteps.of({ list });
});

export const layer = Layer.effect(DetectedManualSteps, make);
