import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type PeerIntroductionRequest, PeerIntroductionResult } from "@t3tools/contracts/peerLink";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { Tool, Toolkit } from "effect/ai";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { introduce } from "./IntroducePeers.ts";
import * as PeerIntroduction from "./PeerIntroduction.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

const a = descriptorOf("environment-a", "Atlas");
const b = descriptorOf("environment-b", "Box", { peerIntroduction: true });
const c = descriptorOf("environment-c", "Cabin", { peerIntroduction: true });
const decodeIntroduction = Schema.decodeUnknownOption(PeerIntroductionResult);

it("only a full-access peer may introduce another machine, even for a narrower grant", () => {
  const caller = {
    sessionId: AuthSessionId.make("introducer"),
    label: a.label,
    peerLink: true,
    peerEnvironmentId: a.environmentId,
    access: "full-access" as const,
  };
  for (const access of AuthMcpClientAccess.literals) {
    expect(PeerIntroduction.mayIntroduce({ ...caller, access }, undefined)).toBe(
      access === "full-access",
    );
  }
  expect(PeerIntroduction.mayIntroduce(caller, "auto")).toBe(false);
  expect(PeerIntroduction.mayIntroduce({ ...caller, peerLink: false }, undefined)).toBe(false);
});

const reply = Schema.Struct({ label: Schema.String });
const toolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Name this test machine.",
    success: reply,
    failure: OrchestratorMcpFailure,
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
);

const machine = Effect.fn("test.introductionMachine")(function* (descriptor: typeof a) {
  const services = yield* Layer.build(layerLinkingEnvironment(descriptor));
  const links = Context.get(services, PeerLinks.PeerLinks);
  const handlers = McpToolAccess.toLayer(toolkit, {
    probe: McpToolAccess.reads(() => Effect.succeed({ label: descriptor.label })),
  });
  const served = yield* servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(toolkit, handlers),
    Layer.empty,
    { links },
  );
  const client = Context.get(services, PeerMcpClient.PeerMcpClient);
  return {
    ...served,
    links,
    probe: (peer: typeof a) =>
      client.call({
        environmentId: peer.environmentId,
        tool: "probe",
        arguments: {},
        limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
        success: reply,
        deadline: Duration.seconds(10),
      }),
    linkSettings: Context.get(services, ServerSettings.ServerSettingsService),
  };
});

const fleet = Effect.gen(function* () {
  const atlas = yield* machine(a);
  const box = yield* machine(b);
  const cabin = yield* machine(c);
  yield* linkTo(atlas.links, box, "full-access");
  yield* linkTo(atlas.links, cabin, "full-access");
  const run = introduce(b.environmentId, c.label, "auto").pipe(
    Effect.provideService(PeerLinks.PeerLinks, atlas.links),
  );
  return { atlas, box, cabin, run };
});

const runtime = Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer, FetchHttpClient.layer);

it.effect.each(["expired", "rejected"] as const)(
  "a direction marked %s must be unlinked first and stays untouched",
  (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { atlas, box, cabin, run } = yield* fleet;
        yield* linkTo(box.links, cabin, "read-only");
        if (state === "rejected") yield* box.links.recordRejected(c.environmentId);
        else {
          yield* TestClock.adjust(Duration.days(31));
          yield* linkTo(atlas.links, box, "full-access");
          yield* linkTo(atlas.links, cabin, "full-access");
        }
        const stored = yield* box.links.listStored;
        const error = yield* run.pipe(Effect.flip);
        expect(error.message).toContain("Unlink Cabin on Box");
        expect(yield* box.links.listStored).toEqual(stored);
        expect(yield* cabin.links.listStored).toEqual([]);
      }),
    ).pipe(Effect.provide(runtime)),
);

it.effect(
  "a revoked introducer link is marked rejected and the remedy names the right machine",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { atlas, cabin, run } = yield* fleet;
        yield* cabin.auth.revokeSession((yield* cabin.linkedSessions)[0]!.sessionId);
        const error = yield* run.pipe(Effect.flip);
        expect(error.message).toContain("Link Cabin again");
        expect(error.message).not.toContain("cleanup");
        expect(
          (yield* atlas.links.listStored).find((link) => link.environmentId === c.environmentId)
            ?.rejectedAt,
        ).toBeDefined();
      }),
    ).pipe(Effect.provide(runtime)),
);

it.effect("a legacy full-access session without an environment id needs relinking", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { box, cabin } = yield* fleet;
      const session = yield* box.auth.issueMcpClientSession({
        label: a.label,
        access: "full-access",
        peerLink: true,
        client: { deviceType: "bot" },
      });
      const api = yield* PeerLinks.clientForLink(yield* HttpClient.HttpClient, box.url);
      const run = Hex.encode(yield* (yield* SecureRandom.SecureRandom).randomBytes(32));
      const answer = yield* api.introduce({
        headers: { authorization: `Bearer ${session.token}` },
        payload: { action: "prepare", run, other: c.environmentId, url: cabin.url, access: "auto" },
      });
      expect(answer.status).toBe("relink");
    }),
  ).pipe(Effect.provide(runtime)),
);

const unfinished = Effect.gen(function* () {
  const { atlas, box, cabin } = yield* fleet;
  const http = yield* HttpClient.HttpClient;
  const run = Hex.encode(yield* (yield* SecureRandom.SecureRandom).randomBytes(32));
  const endpoint = (id: typeof b.environmentId) =>
    Effect.gen(function* () {
      const peer = yield* atlas.links.resolve(id);
      const api = yield* PeerLinks.clientForLink(http, peer.url);
      return (payload: PeerIntroductionRequest) =>
        api.introduce({
          headers: { authorization: `Bearer ${peer.token}` },
          payload,
        });
    });
  const left = yield* endpoint(b.environmentId);
  const right = yield* endpoint(c.environmentId);
  for (const [send, other, url] of [
    [left, c, cabin.url],
    [right, b, box.url],
  ] as const) {
    expect(
      (yield* send({ action: "prepare", run, other: other.environmentId, url, access: "auto" }))
        .status,
    ).toBe("ready");
  }
  for (const [issuer, recipient] of [
    [left, right],
    [right, left],
  ] as const) {
    const grant = yield* issuer({ action: "issue", run });
    if (grant.status !== "issued") return yield* Effect.die("Expected a grant");
    expect((yield* recipient({ action: "accept", run, credential: grant.credential })).status).toBe(
      "ok",
    );
  }
  return { box, cabin, left, right, run };
});

it.effect(
  "a restarted introduction service undoes only unfinished grants and its own insertions",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { box, cabin } = yield* unfinished;
        const replacement = yield* linkTo(cabin.links, box, "read-only");
        yield* box.restartIntroductions;
        yield* cabin.restartIntroductions;
        expect(yield* box.links.listStored).toEqual([]);
        expect(yield* cabin.links.listStored).toEqual([replacement]);
        expect((yield* box.linkedSessions).length).toBe(2);
        expect((yield* cabin.linkedSessions).length).toBe(1);
        yield* cabin.probe(b);
      }),
    ).pipe(Effect.provide(runtime)),
);

it.effect("a late cancellation undoes a finished side across the preparation deadline", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { box, cabin, left, right, run } = yield* unfinished;
      yield* TestClock.adjust(Duration.seconds(119));
      expect((yield* left({ action: "finish", run })).status).toBe("ok");
      yield* TestClock.adjust(Duration.seconds(2));
      expect(yield* cabin.links.listStored).toEqual([]);
      expect((yield* right({ action: "finish", run })).status).toBe("failed");
      expect((yield* left({ action: "cancel", run })).status).toBe("ok");
      expect(yield* box.links.listStored).toEqual([]);
      expect((yield* box.linkedSessions).length).toBe(1);
      expect((yield* right({ action: "cancel", run })).status).not.toBe("ok");
    }),
  ).pipe(Effect.provide(runtime)),
);

it.effect(
  "recovery preserves completed links and refuses cancellation after its grace period",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { box, cabin, left, right, run } = yield* unfinished;
        expect((yield* left({ action: "finish", run })).status).toBe("ok");
        expect((yield* right({ action: "finish", run })).status).toBe("ok");
        yield* box.restartIntroductions;
        yield* cabin.restartIntroductions;
        yield* TestClock.adjust(Duration.minutes(3));
        expect((yield* left({ action: "cancel", run })).status).toBe("failed");
        expect(yield* box.probe(c)).toEqual({ label: c.label });
        expect(yield* cabin.probe(b)).toEqual({ label: b.label });
      }),
    ).pipe(Effect.provide(runtime)),
);

it.effect(
  "introduces three loopback machines 20 times, verifies both grants and rolls back a failed direction",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const send = yield* FetchHttpClient.Fetch;
        let unreachable: string | undefined;
        const secrets: string[] = [];
        const output: string[] = [];
        const logger = Logger.make(({ message, cause }) => {
          output.push(JSON.stringify(message), JSON.stringify(cause));
        });
        const check = Effect.gen(function* () {
          const { box, cabin, run } = yield* fleet;
          for (let round = 0; round < 20; round++) {
            const results = yield* run;
            output.push(JSON.stringify(results));
            expect(results.map((result) => result.existing)).toEqual([false, false]);
            expect(yield* Effect.all([box.probe(c), cabin.probe(b)], { concurrency: 2 })).toEqual([
              { label: c.label },
              { label: b.label },
            ]);
            const before = yield* Effect.all([box.linkedSessions, cabin.linkedSessions]);
            expect(
              before.map((sessions) => sessions.map((session) => session.client.label).toSorted()),
            ).toEqual([
              ["T3.CodeShip · Atlas", "T3.CodeShip · Cabin · via Atlas"],
              ["T3.CodeShip · Atlas", "T3.CodeShip · Box · via Atlas"],
            ]);
            const retry = yield* run;
            output.push(JSON.stringify(retry));
            expect(retry.every((result) => result.existing)).toBe(true);
            const after = yield* Effect.all([box.linkedSessions, cabin.linkedSessions]);
            const ids = (sessions: typeof after) =>
              sessions.flatMap((list) => list.map((session) => session.sessionId));
            expect(ids(after)).toEqual(ids(before));
            yield* cabin.links.unlink(b.environmentId);
            yield* box.links.unlink(c.environmentId);

            unreachable = box.url;
            const failure = yield* run.pipe(Effect.flip);
            unreachable = undefined;
            output.push(failure.message);
            expect(failure.message).toContain(`Cabin could not reach Box at ${box.url}`);
            expect(yield* cabin.links.listStored).toEqual([]);
            expect(yield* box.links.listStored).toEqual([]);
            expect((yield* box.linkedSessions).length).toBe(1);
            expect((yield* cabin.linkedSessions).length).toBe(1);
          }
        });
        const observe: typeof fetch = async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
          if (
            url.pathname === "/api/peer-link/introduction-exchange" &&
            url.origin === unreachable &&
            body.includes('"action":"redeem"')
          ) {
            throw new TypeError("The test machine cannot reach this origin.");
          }
          const response = await send(input, init);
          if (url.pathname === "/api/peer-link/introduce" && body.includes('"action":"issue"')) {
            const answer = decodeIntroduction(await response.clone().json());
            if (answer._tag === "Some" && answer.value.status === "issued")
              secrets.push(Redacted.value(answer.value.credential));
          }
          return response;
        };
        yield* check.pipe(
          Effect.provideService(FetchHttpClient.Fetch, observe),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        );
        expect(secrets.length).toBe(60);
        const transcript = output.join("\n");
        expect(secrets.some((value) => transcript.includes(value))).toBe(false);
      }),
    ).pipe(Effect.provide(runtime)),
);

it.effect("a disabled or older peer refuses before any grants are made", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { box, cabin, run } = yield* fleet;
      yield* Ref.set(cabin.descriptor, descriptorOf(c.environmentId, c.label));
      expect((yield* run.pipe(Effect.flip)).message).toContain("Update T3.CodeShip on Cabin");
      yield* Ref.set(cabin.descriptor, c);
      yield* box.linkSettings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect((yield* run.pipe(Effect.flip)).message).toContain("off on Box");
      expect(yield* cabin.links.listStored).toEqual([]);
    }),
  ).pipe(Effect.provide(runtime)),
);

it.effect("the issuer checks both full-access preparations before issuing a code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { atlas, box, cabin } = yield* fleet;
      const http = yield* HttpClient.HttpClient;
      const random = yield* SecureRandom.SecureRandom;
      const api = yield* PeerLinks.clientForLink(http, box.url);
      const run = Hex.encode(yield* random.randomBytes(32));
      const payload = {
        action: "prepare",
        run,
        other: c.environmentId,
        url: cabin.url,
        access: "full-access",
      } as const;
      yield* atlas.links.unlink(c.environmentId);
      const full = yield* atlas.links.resolve(b.environmentId);
      const headers = { authorization: `Bearer ${full.token}` };
      expect((yield* api.introduce({ headers, payload })).status).toBe("ready");
      const refused = yield* api.introduce({ headers, payload: { action: "issue", run } });
      expect(refused.status).toBe("failed");
      yield* linkTo(atlas.links, box, "auto");
      const limited = yield* atlas.links.resolve(b.environmentId);
      const denied = yield* api.introduce({
        headers: { authorization: `Bearer ${limited.token}` },
        payload: { ...payload, run: Hex.encode(yield* random.randomBytes(32)) },
      });
      expect(denied.status).toBe("denied");
    }),
  ).pipe(Effect.provide(runtime)),
);

it.effect(
  "a different verifier cannot spend a grant and a successful exchange cannot be replayed",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const send = yield* FetchHttpClient.Fetch;
        const random = yield* SecureRandom.SecureRandom;
        const wrong = Hex.encode(yield* random.randomBytes(32));
        const answers: number[] = [];
        const intercept: typeof fetch = async (input, init) => {
          const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
          if (!body.includes('"action":"redeem"')) return send(input, init);
          const altered = JSON.stringify({ ...JSON.parse(body), verifier: wrong });
          const refused = await send(input, { ...init, body: altered });
          answers.push(refused.status);
          await refused.body?.cancel();
          const response = await send(input, init);
          const replay = await send(input, init);
          answers.push(response.status, replay.status);
          await replay.body?.cancel();
          return response;
        };
        yield* fleet.pipe(
          Effect.flatMap(({ run }) => run),
          Effect.provideService(FetchHttpClient.Fetch, intercept),
        );
        expect(answers).toEqual([403, 200, 403, 403, 200, 403]);
      }),
    ).pipe(Effect.provide(runtime)),
);

it.effect(
  "a lost second answer removes both fresh links and preserves a pre-existing direction",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const send = yield* FetchHttpClient.Fetch;
        const { box, cabin, run } = yield* fleet;
        const intercept: typeof fetch = async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          const response = await send(input, init);
          if (
            url.origin === box.url &&
            init?.body instanceof Uint8Array &&
            new TextDecoder().decode(init.body).includes('"action":"accept"')
          ) {
            await response.body?.cancel();
            return new Response(null, { status: 502 });
          }
          return response;
        };
        const fail = run.pipe(Effect.provideService(FetchHttpClient.Fetch, intercept), Effect.flip);
        yield* fail;
        expect(yield* cabin.links.listStored).toEqual([]);
        expect(yield* box.links.listStored).toEqual([]);
        expect((yield* box.linkedSessions).length).toBe(1);
        expect((yield* cabin.linkedSessions).length).toBe(1);
        const prior = yield* linkTo(cabin.links, box, "read-only");
        yield* fail;
        expect(yield* cabin.links.listStored).toEqual([prior]);
        expect(yield* box.links.listStored).toEqual([]);
        expect((yield* box.linkedSessions).length).toBe(2);
        expect((yield* cabin.linkedSessions).length).toBe(1);

        yield* cabin.links.unlink(b.environmentId);
        const replaceBeforeCleanup = HttpClient.transform(
          yield* HttpClient.HttpClient,
          (response, request) =>
            request.url.startsWith(cabin.url) &&
            request.body._tag === "Uint8Array" &&
            new TextDecoder().decode(request.body.body).includes('"action":"cancel"')
              ? linkTo(cabin.links, box, "read-only").pipe(Effect.orDie, Effect.andThen(response))
              : response,
        );
        yield* fail.pipe(Effect.provideService(HttpClient.HttpClient, replaceBeforeCleanup));
        expect((yield* cabin.links.listStored).map((link) => link.access)).toEqual(["read-only"]);
        expect(yield* cabin.probe(b)).toEqual({ label: b.label });
      }),
    ).pipe(Effect.provide(runtime)),
);
