import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTaskSharing } from "@t3tools/contracts/scheduledTask";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { scheduleCommand } from "./schedule.ts";
import * as ScheduleMachines from "./scheduleMachines.ts";

const sessions = vi.hoisted(() => ({ scopes: [] as Array<ReadonlyArray<string>>, revoked: 0 }));
vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueSession: (input) =>
        Effect.map(DateTime.now, (expiresAt) => {
          const scopes = input?.scopes ?? [];
          sessions.scopes.push(scopes);
          return {
            sessionId: AuthSessionId.make("schedule-session"),
            token: "test-bearer",
            method: "bearer-access-token" as const,
            subject: "cli",
            client: { deviceType: "bot" as const },
            expiresAt,
            scopes,
          };
        }),
      revokeSession: () =>
        Effect.sync(() => {
          sessions.revoked++;
          return true;
        }),
    }),
  };
});

const machine = (id: string, label: string) => ({ environmentId: EnvironmentId.make(id), label });
const VPS = machine("environment-vps", "VPS");
const VPS2 = machine("environment-vps-2", "VPS 2");
const MAC = machine("environment-mac", "MacBook");
const PC = machine("environment-pc", "PC");
const revision = { at: "2026-12-31T00:00:00.000Z", environmentId: VPS.environmentId };
const link = ({ environmentId }: typeof VPS) => ({ environmentId, expiresAt: revision.at });
const task = (title: string, shared: Partial<ScheduledTaskSharing> | null) => ({
  id: ScheduledTaskId.make(`scheduled-task:${title}`),
  title,
  enabled: title !== "Cleanup",
  shared:
    shared === null
      ? null
      : { revision, project: { type: "none" as const }, excludedEnvironmentIds: [], ...shared },
});
const report = ScheduleMachines.machineDependence(MAC, [VPS, PC], {
  tasks: [
    task("Doctor", { runOn: "one" }),
    task("Cleanup", { runOn: "one", excludedEnvironmentIds: [VPS.environmentId] }),
    task("On every machine", {}),
    task("Only here", null),
  ],
  projectMachineOrders: [
    {
      project: { type: "none" },
      order: [VPS.environmentId, MAC.environmentId, PC.environmentId],
      witnessEnvironmentId: VPS.environmentId,
      revision,
    },
  ],
  peerLinks: { enabled: true, links: [link(VPS), link(PC)] },
});

const fixture = Effect.fn("cli.schedule.fixture")(function* (online = true) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-schedule-machines-" });
  if (online) {
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3773,
      }),
    });
  }
  return (...args: ReadonlyArray<string>) =>
    Command.runWith(scheduleCommand, { version: "0.0.0" })([
      "machines",
      ...args,
      "--base-dir",
      baseDir,
    ]);
});

const services = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
);

// Each test reads everything its console holds, so none may share one.
it.layer(services, { buildPerTest: true })("t3 schedule machines", (it) => {
  it.effect("names the machine each one-machine task cannot run without", () =>
    Effect.gen(function* () {
      const run = yield* fixture();
      using request = vi
        .spyOn(ScheduleMachines, "request")
        .mockReturnValue(Effect.succeed(report) as never);
      yield* run();
      expect(request.mock.calls).toEqual([["http://127.0.0.1:3773"]]);
      const output = (yield* TestConsole.logLines).join("\n");
      expect(output).toContain(
        "Tasks that run on one machine at a time: 2. Votes are as MacBook counts them.",
      );
      expect(output.slice(output.indexOf("\nDoctor"))).toBe(`
Doctor
  VPS      runs it, 2 votes as witness, decides 4 of 4 cases, nothing runs without it
  MacBook  runs it, 1 vote, decides 0 of 4 cases
  PC       runs it, 1 vote, decides 0 of 4 cases

Cleanup  [paused]
  MacBook  runs it, 1 vote, decides 1 of 4 cases
  PC       runs it, 1 vote, decides 1 of 4 cases
  VPS      only votes, 2 votes as witness, decides 3 of 4 cases, nothing runs without it`);

      yield* run("--json");
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toEqual(report);
    }).pipe(Effect.scoped),
  );

  it.effect("says when this machine's next run adds machines to the order", () =>
    Effect.gen(function* () {
      const run = yield* fixture();
      using _request = vi.spyOn(ScheduleMachines, "request").mockReturnValue(
        Effect.succeed(
          ScheduleMachines.machineDependence(MAC, [VPS], {
            tasks: [task("Doctor", { runOn: "one" })],
            peerLinks: { enabled: true, links: [link(VPS), link(PC)] },
          }),
        ) as never,
      );
      yield* run();
      const output = (yield* TestConsole.logLines).join("\n");
      expect(output).toContain("MacBook is not in the project's machine order.");
      // A linked machine without a name here still shows up as a voter.
      expect(output).toMatch(/environment-pc +runs it, 1 vote, decides 2 of 4 cases/);
    }).pipe(Effect.scoped),
  );

  it.effect("counts a claim policy's voters, not the machine order's", () =>
    Effect.gen(function* () {
      const run = yield* fixture();
      const doctor = task("Doctor", { runOn: "one" });
      const runners = [VPS.environmentId, VPS2.environmentId];
      const voters = [...runners, MAC.environmentId].map((environmentId) => ({
        environmentId,
        incarnation: `records-of-${environmentId}`,
      }));
      using _request = vi.spyOn(ScheduleMachines, "request").mockReturnValue(
        Effect.succeed(
          ScheduleMachines.machineDependence(MAC, [VPS, VPS2, PC], {
            tasks: [doctor],
            claimPolicies: [{ taskId: doctor.id, voters, runners, revision }],
            peerLinks: { enabled: true, links: [link(VPS), link(VPS2), link(PC)] },
          }),
        ) as never,
      );
      yield* run();
      const output = (yield* TestConsole.logLines).join("\n");
      expect(output).not.toContain("is not in the project's machine order");
      expect(output.slice(output.indexOf("\nDoctor"))).toBe(`
Doctor
  VPS      runs it, 1 vote, decides 2 of 4 cases
  VPS 2    runs it, 1 vote, decides 2 of 4 cases
  MacBook  only votes, 1 vote, decides 2 of 4 cases`);
    }).pipe(Effect.scoped),
  );

  it.effect("only asks to read, and ends its session when the server refuses", () =>
    Effect.gen(function* () {
      const run = yield* fixture();
      const denied: typeof globalThis.fetch = () =>
        Promise.resolve(new Response("unavailable", { status: 503 }));
      const refused = yield* run().pipe(
        Effect.provideService(FetchHttpClient.Fetch, denied),
        Effect.flip,
      );
      expect(refused).toMatchObject({
        _tag: "ThreadUsageError",
        detail:
          "Could not read the scheduled tasks. Check that the server is running and up to date.",
      });
      expect(sessions).toEqual({ scopes: [["orchestration:read"]], revoked: 1 });
      const offline = yield* fixture(false);
      expect((yield* offline().pipe(Effect.flip))._tag).toBe("ThreadServerNotRunningError");
    }).pipe(Effect.scoped),
  );
});
