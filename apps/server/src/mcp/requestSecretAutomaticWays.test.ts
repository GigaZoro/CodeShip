// Replays 30 real `request_secret` calls, with made-up names, that reached the owner although a
// machine could do 28 of them by itself. Keep it for every later change to that tool.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpRequestSecretInput } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SecretRequestKind } from "@t3tools/contracts/secretRequest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import type { AutomaticWay } from "../secrets/automaticWays.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const threadId = ThreadId.make("thread:secret-replay");
const runId = RunId.make("run:secret-replay");
const providerInstanceId = ProviderInstanceId.make("codex");
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:secret-replay"),
  requestNamespace: "provider-session:secret-replay",
  thread: {
    threadId,
    providerSessionId: "provider-session:secret-replay",
    providerInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

type Card = Extract<OrchestrationV2ServerCommand, { readonly type: "secret_request.record" }>;

/** Calls `request_secret` once per input on a machine with these ways; the owner declines each card. */
const ask = (
  inputs: ReadonlyArray<OrchestratorMcpRequestSecretInput>,
  waysHere: Partial<Record<SecretRequestKind, ReadonlyArray<AutomaticWay>>>,
) =>
  Effect.gen(function* () {
    const cards = new Map<string, Card>();
    const layerService = OrchestratorMcpService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          ServerSettings.layerTest(),
          MemoryAdmission.layerTest(),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId: ProjectId.make("project:secret-replay") },
                    runs: [
                      {
                        id: runId,
                        status: "running",
                        ordinal: 1,
                        threadId,
                        providerInstanceId,
                        rootNodeId: "node:secret-replay",
                      },
                    ],
                    turnItems: [...cards.values()].map((card) => ({
                      id: card.turnItemId,
                      type: "secret_request",
                      secretStatus: "declined",
                    })),
                  }) as never,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "secret_request.record" && command.secretStatus === "pending")
                  cards.set(command.turnItemId, command);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
          Layer.mock(SecretRequests.SecretRequests)({
            automaticWays: (kind) => Effect.succeed(waysHere[kind] ?? []),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          Layer.mock(PeerLinks.PeerLinks)({ list: Effect.succeed([]) }),
          Layer.mock(CommandRunner.CommandRunner)({}),
        ),
      ),
    );
    const refusals = yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* Effect.forEach(inputs, (input, index) =>
        service
          .requestSecret(scope, { ...input, clientRequestId: `request-${index}` })
          .pipe(Effect.match({ onSuccess: () => null, onFailure: (failed) => failed })),
      );
    }).pipe(Effect.provide(layerService));
    return { cards: [...cards.values()], refusals: refusals.filter((failed) => failed !== null) };
  });

const pastRequests = (
  kind: SecretRequestKind,
  labels: ReadonlyArray<string>,
): ReadonlyArray<OrchestratorMcpRequestSecretInput> =>
  labels.map((label) => ({ kind, label, reason: "The next step needs it.", delivery: "file" }));

const PAST_REQUESTS = [
  ...pastRequests("administrator-password", [
    "Mac administrator password to stop a stuck indexer",
    "Mac administrator password to stop the file event service",
    "Mac administrator password to allow a command without a password",
    "Mac administrator password to install a helper",
    "Mac administrator password to read a system log",
    "Mac administrator password to remove an old service",
    "Mac administrator password to restart the screen service",
    "Mac administrator password to free disk space",
    "Server password to install a package",
    "Server password to install a build tool",
    "Server password to restart after an update",
    "Server password to restart after a kernel update",
    "Server password to install a browser library",
    "Server password to change a service file",
  ]),
  ...pastRequests("one-time-code", [
    "Sign-in code for the first server's account",
    "Sign-in code for the first server's second account",
    "Sign-in code for the second server's account",
    "Sign-in code for the second server's second account",
    "New sign-in code, the last one expired",
    "Sign-in code for the test server's account",
  ]),
  ...pastRequests("threadpage-token", [
    "Notes token for the app",
    "Notes token for the nightly script",
    "Notes token for the first agent account",
    "Notes token for the second agent account",
    "Notes token for the second computer",
    "Notes token after it expired",
  ]),
  ...pastRequests("vault-token", [
    "Vault token for the first server",
    "Vault token for the second server",
  ]),
  ...pastRequests("api-key", ["Optional usage key", "Optional model ranking key"]),
];

const way = (id: string): AutomaticWay => ({
  id,
  run: `node ~/.agents/tools/${id}.mjs`,
  when: "it does what you need",
});
const WAYS_ON_THE_OWNERS_MAC = {
  "administrator-password": [way("admin-commands")],
  "one-time-code": [way("server-sign-in")],
  "threadpage-token": [way("notes-app"), way("notes-script")],
  "vault-token": [way("give-token")],
};

it.effect("at most 3 of the 30 past requests reach the owner", () =>
  Effect.gen(function* () {
    assert.lengthOf(PAST_REQUESTS, 30);
    const { cards } = yield* ask(PAST_REQUESTS, WAYS_ON_THE_OWNERS_MAC);
    assert.deepEqual(
      cards.map((card) => card.label),
      ["Optional usage key", "Optional model ranking key"],
    );
  }),
);

it.effect("every refusal names a command that works on this machine", () =>
  Effect.gen(function* () {
    const { refusals } = yield* ask(PAST_REQUESTS, WAYS_ON_THE_OWNERS_MAC);
    assert.lengthOf(refusals, 28);
    for (const refusal of refusals) {
      assert.equal(refusal.code, "automatic_way");
      assert.match(refusal.message, /\n- [a-z-]+: `node ~\/\.agents\/tools\/[a-z-]+\.mjs` when /);
    }
  }),
);

it.effect("a machine without a way asks the owner each time", () =>
  Effect.gen(function* () {
    const { cards, refusals } = yield* ask(PAST_REQUESTS, {});
    assert.lengthOf(cards, 30);
    assert.deepEqual(refusals, []);
  }),
);

it.effect("a request that names no kind asks the owner, as an older agent's call does", () =>
  Effect.gen(function* () {
    const { cards } = yield* ask(
      [{ label: "Token", reason: "Connect the account." }],
      WAYS_ON_THE_OWNERS_MAC,
    );
    assert.lengthOf(cards, 1);
  }),
);

it.effect("ways the agent ruled out no longer stop its request", () =>
  Effect.gen(function* () {
    const input = {
      kind: "threadpage-token",
      label: "Notes token",
      reason: "For a tool the list does not know.",
    } as const;
    const { cards, refusals } = yield* ask(
      [
        { ...input, ruledOut: ["notes-app"] },
        { ...input, ruledOut: ["notes-app", "notes-script"] },
      ],
      WAYS_ON_THE_OWNERS_MAC,
    );
    assert.lengthOf(cards, 1);
    assert.lengthOf(refusals, 1);
    assert.include(refusals[0]?.message, "- notes-script: ");
    assert.notInclude(refusals[0]?.message, "- notes-app: ");
  }),
);

it.effect("the card shows the website and the account the agent named", () =>
  Effect.gen(function* () {
    const { cards } = yield* ask(
      [
        {
          kind: "login",
          label: "Partner portal password",
          reason: "To download the report.",
          host: "portal.acme.dev",
          account: "a@acme.dev",
        },
      ],
      {},
    );
    assert.include(cards[0], { host: "portal.acme.dev", account: "a@acme.dev" });
  }),
);
