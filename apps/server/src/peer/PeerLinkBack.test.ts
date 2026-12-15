import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  AuthStandardClientScopes,
  EnvironmentAuthorizationError,
  mcpClientScopes,
} from "@t3tools/contracts/auth";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpLinkBackInput,
  OrchestratorMcpLinkBackResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { assertMayLinkBack } from "../mcp/linkOrigin.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as MemoryAdmission from "../resourceTelemetry/MemoryAdmission.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SharedSettings from "../sharedSettings/SharedSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinkBack from "./PeerLinkBack.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as CommandRunner from "../commandRunner/CommandRunner.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

// Linking both ways: Laptop links Box and asks it to link back over the new link, with a code
// Laptop made itself. Both machines run real linking, OAuth and `/mcp`; only Box's threads and
// projects are mocks, since linking back touches neither.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const desk = descriptorOf("environment-desk", "Desk");

const limits = { runtimeMode: "full-access", interactionMode: "default" } as const;
const decodeLinkBackInput = Schema.decodeUnknownEffect(OrchestratorMcpLinkBackInput);
/** Whoever links from this machine's own Settings: its owner. */
const owner = { scopes: AuthStandardClientScopes };

type LinkingContext = Context.Context<
  PeerLinks.PeerLinks | PeerMcpClient.PeerMcpClient | ServerEnvironment.ServerEnvironment
>;

/** What a machine's linking and signing in need from its own environment. */
const layerBack = <E, R>(
  linking: LinkingContext,
  auth: Layer.Layer<EnvironmentAuth.EnvironmentAuth, E, R>,
  addresses: ReadonlyArray<string>,
  inspectConnector: ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"]["inspectConnector"] = Effect.succeed(
    null,
  ),
) =>
  PeerLinkBack.layer.pipe(
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(auth),
    Layer.provide(
      Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({ inspectConnector }),
    ),
    Layer.provide(
      Layer.succeed(DirectEndpoints.DirectEndpoints, {
        resolveAvailable: Effect.fn("test.availableDirectEndpoints")(() =>
          Effect.succeed(
            addresses.map((httpBaseUrl) => ({ kind: "tailnet" as const, httpBaseUrl })),
          ),
        ),
        resolve: Effect.fn("test.directEndpoints")(() =>
          Effect.succeed(
            addresses.map((httpBaseUrl) => ({ kind: "tailnet" as const, httpBaseUrl })),
          ),
        ),
      }),
    ),
  );

/** Box's `/mcp`: its real orchestrator tools, answering `t3_link_back` with Box's own links. */
const serveBox = (boxLinking: LinkingContext) =>
  servePeer(
    box,
    McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
      Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
      Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
      Layer.provide(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/projects" }),
      ),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-link-back-box-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      ),
      Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.merge(ServerSettings.layerTest(), MemoryAdmission.layerTest())),
      Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
      Layer.provide(
        Layer.merge(
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(CommandRunner.CommandRunner)({}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
          Layer.mock(SharedSettings.SharedSettings)({}),
          // Box answers with its own links; only the code it is given reaches anything.
          layerBack(boxLinking, Layer.mock(EnvironmentAuth.EnvironmentAuth)({}), []),
        ),
      ),
      Layer.provide(Layer.succeedContext(boxLinking)),
    ),
  );

/** What Laptop's client reports for a call whose answer never came back. */
const lostAnswer = new OrchestratorMcpFailure({
  code: "no_answer",
  executed: "unknown",
  message: "The linked environment stopped answering.",
});

/** What Laptop's client reports for an answer that came back but could not be read. */
const unreadableAnswer = new OrchestratorMcpFailure({
  code: "peer_schema_error",
  message: "The linked environment answered with a result this version cannot read.",
});

/** Laptop's calls to Box, each answer lost: after Box ran the call, or before it reached Box. */
const losingAnswers =
  (ranThere: boolean, failure: OrchestratorMcpFailure = lostAnswer) =>
  (peer: PeerMcpClient.PeerMcpClient["Service"]): PeerMcpClient.PeerMcpClient["Service"] => ({
    ...peer,
    call: (input) =>
      (ranThere ? Effect.asVoid(peer.call(input)) : Effect.void).pipe(
        Effect.andThen(Effect.fail(failure)),
      ),
  });

/** Laptop: reachable by Box, minting its own pairing codes, and recording each. */
const makeLaptopWith = Effect.fn("test.makeLaptop")(function* (
  calls: (
    peer: PeerMcpClient.PeerMcpClient["Service"],
  ) => PeerMcpClient.PeerMcpClient["Service"] = (peer) => peer,
) {
  const served = yield* servePeer(laptop, Layer.empty);
  const built = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const linking = Context.add(
    built,
    PeerMcpClient.PeerMcpClient,
    calls(Context.get(built, PeerMcpClient.PeerMcpClient)),
  );
  const minted = yield* Ref.make<
    ReadonlyArray<{ readonly id: string; readonly credential: string }>
  >([]);
  const auth = EnvironmentAuth.EnvironmentAuth.of({
    ...served.auth,
    createPairingLink: (input) =>
      served.auth
        .createPairingLink(input)
        .pipe(
          Effect.tap((issued) =>
            Ref.update(minted, (all) => [...all, { id: issued.id, credential: issued.credential }]),
          ),
        ),
  });
  const back = yield* Layer.build(
    layerBack(linking, Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth), [served.url]).pipe(
      Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost")),
    ),
  );
  return {
    served,
    minted,
    links: Context.get(linking, PeerLinks.PeerLinks),
    peer: Context.get(linking, PeerMcpClient.PeerMcpClient),
    back: Context.get(back, PeerLinkBack.PeerLinkBack),
  };
});
const makeLaptop = makeLaptopWith();

/** Box: its own links, reached at its `/mcp` as `served`. */
const makeBox = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(box).pipe(Layer.build);
  const served = yield* serveBox(linking);
  return {
    served,
    links: Context.get(linking, PeerLinks.PeerLinks),
    settings: Context.get(linking, ServerSettings.ServerSettingsService),
  };
});

const linkBoth = (
  l: Effect.Success<ReturnType<typeof makeLaptopWith>>,
  b: Effect.Success<typeof makeBox>,
  access: AuthMcpClientAccess,
  reverse: AuthMcpClientAccess,
) =>
  b.served.auth.issuePairingCredential().pipe(
    Effect.flatMap((pairing) =>
      l.back.link(
        {
          url: b.served.url,
          pairingCode: pairing.credential,
          access,
          expectedEnvironmentId: box.environmentId,
          reverse: { access: reverse },
        },
        owner,
      ),
    ),
  );

const withLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const logger = Logger.make(({ message, cause }) => {
      lines.push(JSON.stringify(message), JSON.stringify(cause));
    });
    const result = yield* effect.pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
    return { result, logs: lines.join("\n") };
  });

it.effect("links both ways in one step, with the access chosen for the other machine", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const l = yield* makeLaptop;
      const b = yield* makeBox;
      const { result: linked, logs } = yield* withLogs(linkBoth(l, b, "full-access", "auto"));

      expect(linked.access).toBe("full-access");
      expect(linked.back).toEqual({ status: "linked", access: "auto" });
      // Box now holds a link to Laptop with the access Laptop chose, and Laptop's session for it
      // is the one Box's agents act through.
      const reverse = Option.getOrThrow(yield* b.links.get(laptop.environmentId));
      expect(reverse.access).toBe("auto");
      expect(reverse.label).toBe("Laptop");
      expect((yield* l.served.linkedSessions).map((session) => session.client.label)).toEqual([
        "T3.CodeShip · Box",
      ]);

      // One code was made for it, and it is spent: it carries nothing anyone can reuse, and it
      // never reached a result or a log.
      const [code] = yield* Ref.get(l.minted);
      expect(logs).not.toContain(code!.credential);
      expect(JSON.stringify(linked)).not.toContain(code!.credential);
      const reused = yield* l.served.auth
        .consumeMcpApprovalCode(code!.credential, "auto")
        .pipe(Effect.result);
      expect(Result.isFailure(reused)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("does not ask Box to link back below full access, and makes no code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const l = yield* makeLaptop;
      const b = yield* makeBox;
      const linked = yield* linkBoth(l, b, "auto", "auto");

      expect(linked.access).toBe("auto");
      expect(linked.back?.status).toBe("not_linked");
      expect(yield* Ref.get(l.minted)).toEqual([]);
      expect(yield* b.links.get(laptop.environmentId)).toEqual(Option.none());
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const cloudInterfaces = {
  tailscale0: [
    {
      family: "IPv4" as const,
      address: "100.90.40.7",
      netmask: "255.255.255.255",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: "100.90.40.7/32",
    },
    {
      family: "IPv6" as const,
      address: "fd7a:115c:a1e0::7",
      netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: "fd7a:115c:a1e0::7/128",
      scopeid: 0,
    },
  ],
};

it.effect.each([
  {
    name: "uses the VPS's HTTPS tunnel on an IPv4 listener",
    host: "0.0.0.0",
    relay: "vps.t3coderelay.com",
    hints: [],
    expected: ["https://vps.t3coderelay.com"],
  },
  {
    name: "prefers HTTPS and keeps reachable Tailscale IPv6 and MagicDNS origins",
    host: "::",
    relay: "vps.t3coderelay.com",
    hints: ["http://vps.example.ts.net:3773/", "https://vps.t3coderelay.com/"],
    expected: [
      "https://vps.t3coderelay.com",
      "http://vps.example.ts.net:3773",
      "http://[fd7a:115c:a1e0::7]:3773",
    ],
  },
  {
    name: "reports no reachable address for CGNAT alone without minting a code",
    host: "0.0.0.0",
    relay: null,
    hints: ["http://127.0.0.1:3773/", "http://192.168.1.7:3773/"],
    expected: [],
  },
])("$name", ({ host, relay, hints, expected }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const forward: PeerLink = {
      environmentId: box.environmentId,
      label: box.label,
      urls: ["https://box.example.ts.net"],
      access: "full-access",
      linkedAt: now,
      expiresAt: DateTime.add(now, { days: 30 }),
      lastReachedAt: now,
      lastError: null,
    };
    const advertised = yield* Ref.make<ReadonlyArray<string>>([]);
    const minted = yield* Ref.make(0);
    const linking = yield* Layer.build(
      Layer.mergeAll(
        Layer.mock(PeerLinks.PeerLinks)({ link: () => Effect.succeed(forward) }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({
          call: Effect.fn("test.recordLinkBack")(function* (input) {
            const { urls } = yield* decodeLinkBackInput(input.arguments).pipe(Effect.orDie);
            yield* Ref.set(advertised, urls);
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Recorded link-back addresses",
            });
          }),
        }),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(laptop.environmentId),
          getDescriptor: Effect.succeed(laptop),
        }),
      ),
    );
    const endpoints = DirectEndpoints.resolveBoundEndpoints({
      host,
      onCloudVm: true,
      platform: "linux",
      port: 3773,
      interfaces: cloudInterfaces,
    });
    const layer = layerBack(
      linking,
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        createPairingLink: () =>
          Ref.update(minted, (count) => count + 1).pipe(
            Effect.as({
              id: "code-1",
              credential: "secret-code",
              scopes: mcpClientScopes("auto"),
              subject: "one-time-token",
              createdAt: now,
              expiresAt: DateTime.add(now, { minutes: 2 }),
            }),
          ),
        revokePairingLink: () => Effect.succeed(true),
      }),
      endpoints.map(({ httpBaseUrl }) => httpBaseUrl),
      Effect.succeed(
        relay === null
          ? null
          : {
              hostname: relay,
              origin: "http://127.0.0.1:3773",
              pid: 1,
              readyConnections: 1,
              protocol: null,
            },
      ),
    );
    const back = yield* PeerLinkBack.PeerLinkBack.pipe(Effect.provide(layer));
    const result = yield* back.link(
      {
        url: forward.urls[0]!,
        pairingCode: "box-code",
        access: "full-access",
        reverse: { access: "auto", urls: hints },
      },
      owner,
    );

    const urls = yield* Ref.get(advertised);
    expect(urls).toEqual(expected);
    expect(yield* Effect.forEach(urls, PeerLinks.peerOrigin)).toEqual(urls);
    expect(yield* Ref.get(minted)).toBe(expected.length === 0 ? 0 : 1);
    if (expected.length === 0) {
      expect(result.back).toMatchObject({
        status: "not_linked",
        message: expect.stringContaining("This machine has no address that Box could reach it at"),
      });
    }
  }).pipe(Effect.scoped),
);

it.effect("still names where it signed in from after the link renews", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const l = yield* makeLaptop;
      const b = yield* makeBox;
      const pairing = yield* b.served.auth.issuePairingCredential();
      yield* l.links.link({
        url: b.served.url,
        pairingCode: pairing.credential,
        access: "full-access",
      });
      yield* TestClock.adjust(Duration.days(21));
      yield* l.links.renew(box.environmentId);
      const code = yield* l.served.auth.issuePairingCredential();

      const linked = yield* l.peer.call({
        environmentId: box.environmentId,
        tool: "t3_link_back",
        arguments: {
          environmentId: laptop.environmentId,
          urls: [l.served.url],
          pairingCode: code.credential,
          access: "auto",
        },
        limits,
        success: OrchestratorMcpLinkBackResult,
      });

      expect(linked).toEqual({
        environmentId: laptop.environmentId,
        label: "Laptop",
        access: "auto",
      });
      expect(Option.isSome(yield* b.links.get(laptop.environmentId))).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses a link that signed in from another environment", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const l = yield* makeLaptop;
      const b = yield* makeBox;
      // Desk is linked to Box with full access, but it is not Laptop.
      const deskLinking = yield* layerLinkingEnvironment(desk).pipe(Layer.build);
      yield* linkTo(Context.get(deskLinking, PeerLinks.PeerLinks), b.served, "full-access");
      const code = yield* l.served.auth.issuePairingCredential();

      const refused = yield* Context.get(deskLinking, PeerMcpClient.PeerMcpClient)
        .call({
          environmentId: box.environmentId,
          tool: "t3_link_back",
          arguments: {
            environmentId: laptop.environmentId,
            urls: [l.served.url],
            pairingCode: code.credential,
            access: "full-access",
          },
          limits,
          success: OrchestratorMcpLinkBackResult,
        })
        .pipe(Effect.flip);

      expect(refused).toBeInstanceOf(OrchestratorMcpFailure);
      expect(refused.code).toBe("capability_denied");
      expect(yield* b.links.get(laptop.environmentId)).toEqual(Option.none());
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps the link made here when Box is an older version without link back", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const l = yield* makeLaptop;
      const oldBox = yield* servePeer(box, Layer.empty);
      const pairing = yield* oldBox.auth.issuePairingCredential();
      const { result: linked, logs } = yield* withLogs(
        l.back.link(
          {
            url: oldBox.url,
            pairingCode: pairing.credential,
            access: "full-access",
            reverse: { access: "auto" },
          },
          owner,
        ),
      );

      expect(Option.isSome(yield* l.links.get(box.environmentId))).toBe(true);
      expect(linked.back?.status).toBe("not_linked");
      // The code nobody redeemed no longer works, and was never shown.
      const [code] = yield* Ref.get(l.minted);
      const unused = yield* l.served.auth
        .consumeMcpApprovalCode(code!.credential, "auto")
        .pipe(Effect.result);
      expect(Result.isFailure(unused)).toBe(true);
      expect(logs).not.toContain(code!.credential);
      expect(JSON.stringify(linked)).not.toContain(code!.credential);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { name: "lost", failure: lostAnswer },
  { name: "unreadable", failure: unreadableAnswer },
])(
  "reports an unconfirmed link back, not a refusal, when Box links back and its answer is $name",
  ({ failure }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const l = yield* makeLaptopWith(losingAnswers(true, failure));
        const b = yield* makeBox;

        const linked = yield* linkBoth(l, b, "full-access", "auto");

        expect(Option.isSome(yield* b.links.get(laptop.environmentId))).toBe(true);
        expect(linked.back?.status).toBe("unconfirmed");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "reports not linked back and revokes the code when its answer is lost before Box gets it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const l = yield* makeLaptopWith(losingAnswers(false));
        const b = yield* makeBox;

        const linked = yield* linkBoth(l, b, "full-access", "auto");

        expect(Option.isNone(yield* b.links.get(laptop.environmentId))).toBe(true);
        expect(linked.back?.status).toBe("not_linked");
        const [code] = yield* Ref.get(l.minted);
        const unused = yield* l.served.auth
          .consumeMcpApprovalCode(code!.credential, "auto")
          .pipe(Effect.result);
        expect(Result.isFailure(unused)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reports that Box has Linked environments off and keeps the link made here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const l = yield* makeLaptop;
      const b = yield* makeBox;
      // Box's own links check this when it signs in to Laptop; its `/mcp` stays on.
      const pairing = yield* b.served.auth.issuePairingCredential();
      const forward = yield* l.links.link({
        url: b.served.url,
        pairingCode: pairing.credential,
        access: "full-access",
      });
      yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      const back = yield* l.back
        .link(
          {
            url: b.served.url,
            pairingCode: (yield* b.served.auth.issuePairingCredential()).credential,
            access: "full-access",
            reverse: { access: "auto" },
          },
          owner,
        )
        .pipe(Effect.map((linked) => linked.back));

      expect(forward.access).toBe("full-access");
      expect(back?.status).toBe("not_linked");
      expect(back?.status === "not_linked" ? back.message : "").toContain(
        "Linked environments is off",
      );
      expect(yield* b.links.get(laptop.environmentId)).toEqual(Option.none());
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("never replaces a link Box already has to Laptop, even an expired one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const l = yield* makeLaptop;
      const b = yield* makeBox;
      // Box linked Laptop by hand long ago; that link has expired since.
      const existing = yield* linkTo(b.links, l.served, "approval-required");
      yield* TestClock.adjust(Duration.days(31));
      const linked = yield* linkBoth(l, b, "full-access", "full-access");

      expect(linked.access).toBe("full-access");
      expect(linked.back?.status).toBe("not_linked");
      expect(linked.back?.status === "not_linked" ? linked.back.message : "").toContain(
        "already has a link",
      );
      const kept = Option.getOrThrow(yield* b.links.get(laptop.environmentId));
      expect(kept.access).toBe("approval-required");
      expect(kept.linkedAt).toEqual(existing.linkedAt);
      // The code Box never redeemed is revoked.
      const [code] = yield* Ref.get(l.minted);
      const unused = yield* l.served.auth
        .consumeMcpApprovalCode(code!.credential, "full-access")
        .pipe(Effect.result);
      expect(Result.isFailure(unused)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses access for Box that the caller here could not grant, before linking", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const l = yield* makeLaptop;
      const b = yield* makeBox;
      const pairing = yield* b.served.auth.issuePairingCredential();
      // A session that may link and grant auto, but not full access.
      const caller = { scopes: [...mcpClientScopes("auto"), AuthAccessWriteScope] };
      const refused = yield* l.back
        .link(
          {
            url: b.served.url,
            pairingCode: pairing.credential,
            access: "full-access",
            reverse: { access: "full-access" },
          },
          caller,
        )
        .pipe(Effect.flip);

      expect(refused).toBeInstanceOf(EnvironmentAuthorizationError);
      expect(yield* l.links.get(box.environmentId)).toEqual(Option.none());
      expect(yield* Ref.get(l.minted)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Laptop linking Box both ways over mocks: `call` answers for Box, `revoke` revokes the code. */
const mockedLinkBoth = Effect.fn("test.mockedLinkBoth")(function* (mocks: {
  readonly call: PeerMcpClient.PeerMcpClient["Service"]["call"];
  readonly revoke: EnvironmentAuth.EnvironmentAuth["Service"]["revokePairingLink"];
}) {
  const now = yield* DateTime.now;
  const forward: PeerLink = {
    environmentId: box.environmentId,
    label: "Box",
    urls: ["https://box.example.ts.net"],
    access: "full-access",
    linkedAt: now,
    expiresAt: DateTime.add(now, { days: 30 }),
    lastReachedAt: now,
    lastError: null,
  };
  const back = yield* Layer.build(
    PeerLinkBack.layerWithoutManagedTunnel.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(PeerLinks.PeerLinks)({ link: () => Effect.succeed(forward) }),
          Layer.mock(PeerMcpClient.PeerMcpClient)({ call: mocks.call }),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(laptop.environmentId),
            getDescriptor: Effect.succeed(laptop),
          }),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({
            createPairingLink: () =>
              Effect.succeed({
                id: "code-1",
                credential: "secret-code",
                scopes: mcpClientScopes("auto"),
                subject: "one-time-token",
                createdAt: now,
                expiresAt: DateTime.add(now, { minutes: 2 }),
              }),
            revokePairingLink: mocks.revoke,
          }),
          Layer.succeed(DirectEndpoints.DirectEndpoints, {
            resolveAvailable: Effect.fn("test.availableDirectEndpoints")(() =>
              Effect.succeed([{ kind: "tailnet" as const, httpBaseUrl: "https://laptop.ts.net" }]),
            ),
            resolve: Effect.fn("test.directEndpoints")(() =>
              Effect.succeed([{ kind: "tailnet" as const, httpBaseUrl: "https://laptop.ts.net" }]),
            ),
          }),
        ),
      ),
    ),
  ).pipe(Effect.map((context) => Context.get(context, PeerLinkBack.PeerLinkBack)));
  return back.link(
    {
      url: forward.urls[0]!,
      pairingCode: "box-code",
      access: "full-access",
      reverse: { access: "auto" },
    },
    owner,
  );
});

it.effect("revokes the code when the call carrying it is interrupted", () =>
  Effect.gen(function* () {
    const calling = yield* Deferred.make<void>();
    const revoked = yield* Ref.make<ReadonlyArray<string>>([]);
    const linkBoth = yield* mockedLinkBoth({
      call: () => Deferred.succeed(calling, undefined).pipe(Effect.andThen(Effect.never)),
      revoke: (id) => Ref.update(revoked, (all) => [...all, id]).pipe(Effect.as(true)),
    });

    const linking = yield* Effect.forkChild(linkBoth);
    yield* Deferred.await(calling);
    yield* Fiber.interrupt(linking);

    expect(yield* Ref.get(revoked)).toEqual(["code-1"]);
  }).pipe(Effect.scoped),
);

it.effect(
  "reports an unconfirmed link back when its answer is lost and the code cannot be revoked",
  () =>
    Effect.gen(function* () {
      const linkBoth = yield* mockedLinkBoth({
        call: () => Effect.fail(lostAnswer),
        revoke: () =>
          Effect.fail(
            new EnvironmentAuth.ServerAuthPairingLinkRevocationError({
              cause: new Error("database is locked"),
            }),
          ),
      });

      const linked = yield* linkBoth;

      expect(linked.back?.status).toBe("unconfirmed");
    }).pipe(Effect.scoped),
);

const scopeOf = (
  client: McpInvocationContext.McpClientCaller | undefined,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: box.environmentId,
  requestNamespace: "client:test",
  thread: undefined,
  client,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});
const linkedClient = (
  overrides: Partial<McpInvocationContext.McpClientCaller> = {},
): McpInvocationContext.McpClientCaller => ({
  sessionId: "session",
  label: "T3.CodeShip · Laptop",
  access: "full-access",
  linked: true,
  linkedFrom: laptop.environmentId,
  ...overrides,
});

it.effect(
  "allows linking back only to the environment a link signed in from, with full access",
  () =>
    Effect.gen(function* () {
      const verdict = (scope: McpInvocationContext.McpInvocationScope) =>
        assertMayLinkBack(scope, laptop.environmentId).pipe(
          Effect.match({ onSuccess: () => "allowed", onFailure: (error) => error.message }),
        );

      expect(yield* verdict(scopeOf(linkedClient()))).toBe("allowed");
      // Not a peer link, such as Claude Code signed in from outside.
      expect(yield* verdict(scopeOf(linkedClient({ linked: false })))).toContain(
        "Only an environment linked",
      );
      expect(yield* verdict(scopeOf(undefined))).toContain("Only an environment linked");
      // Another environment's link, or one made before links named where they came from.
      expect(yield* verdict(scopeOf(linkedClient({ linkedFrom: desk.environmentId })))).toContain(
        "only ask this environment to link back to itself",
      );
      expect(yield* verdict(scopeOf(linkedClient({ linkedFrom: undefined })))).toContain(
        "before linking back was possible",
      );
      // Too little access, whether approved so or narrowed for this call. Auto is not enough:
      // only full access already lets a link do anything here.
      expect(yield* verdict(scopeOf(linkedClient({ access: "auto" })))).toContain(
        "less than full access",
      );
      expect(yield* verdict(scopeOf(linkedClient({ access: "read-only" })))).toContain(
        "less than full access",
      );
      expect(
        yield* verdict(
          scopeOf(
            linkedClient({
              access: "full-access",
              narrowedTo: { runtimeMode: "auto", interactionMode: "default" },
            }),
          ),
        ),
      ).toContain("less than full access");
    }),
);

/** Decodes a link-back outcome as clients from before `unconfirmed` do. */
const decodeAsOlderClient = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("linked"), access: Schema.String }),
    Schema.Struct({ status: Schema.Literal("not_linked"), message: Schema.String }),
  ]),
);
const lostLinkBack = {
  back: { status: "unconfirmed", message: "Box may have linked back, but its answer was lost." },
} as const;

it("tells a client that did not opt in about a lost answer in a status it can decode", () => {
  const sent = PeerLinkBack.backForClient(lostLinkBack, { access: "auto" });
  expect(decodeAsOlderClient(sent.back)).toEqual({
    status: "not_linked",
    message: lostLinkBack.back.message,
  });
});

it("keeps a lost answer unconfirmed for a client that opted in", () => {
  expect(
    PeerLinkBack.backForClient(lostLinkBack, { access: "auto", acceptsUnconfirmed: true }),
  ).toBe(lostLinkBack);
});
