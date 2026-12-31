// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the filesystem boundary.
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { Toolkit } from "effect/ai";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { PEER_LINK_AGENTS_ONLY_NOTE } from "@t3tools/contracts/peerLink";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Project from "../project/ProjectService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, servePeer } from "../peer/PeerLinks.testkit.ts";
import * as LandingReview from "../peer/LandingReview.ts";
import { landingReviewRoute } from "../peer/linkThreadHttp.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";

import * as DateTime from "effect/DateTime";

import { formatLinked, formatLinks } from "./environment.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);

const runCli = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })(args);

/** The batch reports printed so far; the logger writes to the same console. */
const reports = TestConsole.logLines.pipe(
  Effect.map((lines) =>
    lines.filter((line): line is string => typeof line === "string" && line.includes(" linked.")),
  ),
);

/** A machine of the fleet, on a socket of its own. */
const serveMachine = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(descriptor, Layer.empty).pipe(Effect.provideContext(server)),
    ),
  );

it.effect("introduce requires an explicit level and two links held here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-introduce-cli-" });
      const { settingsPath } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      yield* fs.makeDirectory(NodePath.dirname(settingsPath), { recursive: true });
      yield* fs.writeFileString(settingsPath, JSON.stringify({ linkedEnvironmentsEnabled: true }));
      const args = ["environment", "introduce", "box", "desk", "--base-dir", baseDir];
      const unknown = yield* runCli([...args, "--access", "auto"]).pipe(Effect.flip);
      expect(unknown).toMatchObject({ userMessage: "This machine has no link to box." });
      const missing = yield* runCli(args).pipe(Effect.flip);
      expect(missing).not.toMatchObject({ _tag: "UserError" });

      const peers = yield* Effect.forEach(["box", "desk"], (name) =>
        Effect.gen(function* () {
          const descriptor = descriptorOf(name, name, { peerIntroduction: true });
          const linking = yield* Layer.build(layerLinkingEnvironment(descriptor));
          const links = Context.get(linking, PeerLinks.PeerLinks);
          const socket = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
          const peer = yield* servePeer(descriptor, Layer.empty, Layer.empty, { links }).pipe(
            Effect.provideContext(socket),
          );
          const pairing = yield* peer.auth.issuePairingCredential({
            access: "full-access",
            purpose: "peer-link",
          });
          return { url: peer.url, credential: pairing.credential };
        }),
      );
      const input = peers.map(({ url, credential }) => `${url} ${credential}`).join("\n");
      const stdin = Stream.make(new TextEncoder().encode(input));
      yield* runCli([
        "environment",
        "link",
        "--from",
        "-",
        "--access",
        "full-access",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.provideService(Stdio.Stdio, Stdio.make({ ...(yield* Stdio.Stdio), stdin })));
      const command = [...args, "--access", "read-only"];
      yield* runCli(command);
      yield* runCli(command);
      const transcript = (yield* TestConsole.logLines).join("\n");
      expect(peers.some(({ credential }) => transcript.includes(credential))).toBe(false);
      expect(transcript.includes("desk → box: linked with read-only access")).toBe(true);
      expect(transcript.includes("box → desk: already linked, unchanged")).toBe(true);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(layerCliRuntime, TestConsole.layer))),
);

it.effect("links a file of environments, reports each line, and fails when one did not link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-environment-cli-" });
      const { settingsPath } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      yield* fs.makeDirectory(NodePath.dirname(settingsPath), { recursive: true });
      yield* fs.writeFileString(settingsPath, JSON.stringify({ linkedEnvironmentsEnabled: true }));

      const one = yield* serveMachine(descriptorOf("environment-vm-1", "VM 1"));
      const two = yield* serveMachine(descriptorOf("environment-vm-2", "VM 2"));
      const three = yield* serveMachine(descriptorOf("environment-vm-3", "VM 3"));
      const codeFor = (machine: typeof one) =>
        machine.auth
          .issuePairingCredential({ access: "auto", purpose: "peer-link" })
          .pipe(Effect.map((pairing) => pairing.credential));
      const firstCode = yield* codeFor(one);
      const thirdCode = yield* codeFor(three);

      const file = NodePath.join(baseDir, "fleet.txt");
      yield* fs.writeFileString(
        file,
        `# fleet\n${one.url} ${firstCode}\n\n${two.url} not-a-code\n${three.url} ${thirdCode}\n`,
      );
      const link = (from: string) =>
        runCli(["environment", "link", "--from", from, "--access", "auto", "--base-dir", baseDir]);

      const conflict = yield* runCli([
        "environment",
        "link",
        "--from",
        file,
        "--url",
        "http://ignored.invalid",
        "--access",
        "auto",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      expect(conflict).toMatchObject({
        _tag: "EnvironmentLinkUsageError",
        detail: "--from takes its addresses and pairing codes from the file.",
      });

      const failed = yield* link(file).pipe(Effect.flip);
      expect(failed).toMatchObject({ _tag: "EnvironmentLinkBatchError", failed: 1, total: 3 });
      const report = (yield* reports).at(-1) ?? "";
      expect(report).toContain(`${one.url}: linked VM 1 (environment-vm-1) with auto access`);
      expect(report).toContain(`${two.url}: code refused: `);
      expect(report).toContain(`${three.url}: linked VM 3 (environment-vm-3) with auto access`);
      expect(report).toContain("2 of 3 linked.");
      // A pairing code is never printed, whether it worked or not.
      expect(report).not.toContain(firstCode);
      expect(report).not.toContain("not-a-code");
      expect((yield* one.linkedSessions).length).toBe(1);
      expect(yield* two.linkedSessions).toEqual([]);
      expect((yield* three.linkedSessions).length).toBe(1);

      // Retrying the whole file links the failure and leaves the linked ones alone,
      // their codes unused: the first is spent and the third was never valid.
      const retry = NodePath.join(baseDir, "retry.txt");
      yield* fs.writeFileString(
        retry,
        `${one.url} ${firstCode}\n${two.url} ${yield* codeFor(two)}\n${three.url} never-valid\n`,
      );
      yield* link("~/retry.txt").pipe(Effect.provideService(HostProcess.HomeDirectory, baseDir));
      const retried = (yield* reports).at(-1) ?? "";
      expect(retried).toContain(
        `${one.url}: already linked as VM 1 (environment-vm-1), left as it is`,
      );
      expect(retried).toContain(`${two.url}: linked VM 2 (environment-vm-2) with auto access`);
      expect(retried).toContain(
        `${three.url}: already linked as VM 3 (environment-vm-3), left as it is`,
      );
      expect(retried).toContain("3 of 3 linked.");
      expect((yield* one.linkedSessions).length).toBe(1);
      expect((yield* two.linkedSessions).length).toBe(1);
      expect((yield* three.linkedSessions).length).toBe(1);

      // An address may carry credentials; a result line names only its origin.
      const withSecrets = (url: string) =>
        Object.assign(new URL(url), {
          username: "alice",
          password: "hunter2",
          search: "?token=s3cret",
        }).href;
      const secrets = NodePath.join(baseDir, "secrets.txt");
      yield* fs.writeFileString(
        secrets,
        [
          `${withSecrets(one.url)} ${firstCode}`,
          `${withSecrets("http://192.168.1.20:3773")} some-code`,
          `ftp://alice:hunter2@files.example/?token=s3cret some-code`,
        ].join("\n"),
      );
      yield* link(secrets).pipe(Effect.flip);
      const redacted = (yield* reports).at(-1) ?? "";
      expect(redacted).toContain(`${new URL(one.url).origin}: already linked as VM 1`);
      expect(redacted).toContain("http://192.168.1.20:3773: unreachable: ");
      expect(redacted).toContain("line 3: unreachable: ");
      expect(redacted).not.toMatch(/alice|hunter2|s3cret/);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(layerCliRuntime, TestConsole.layer))),
);

it.effect("only the linked publisher can ask the review origin for a decision", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "landing-review-" });
      const { settingsPath, environmentIdPath } = yield* ServerConfig.deriveServerPaths(
        baseDir,
        undefined,
      );
      yield* fs.makeDirectory(NodePath.dirname(settingsPath), { recursive: true });
      yield* fs.writeFileString(settingsPath, JSON.stringify({ linkedEnvironmentsEnabled: true }));
      const calls: unknown[] = [];
      let verifierExit = 0;
      let gitTimeout = false;
      const origin = descriptorOf("source", "Workstation");
      const projectRoot = NodePath.join(baseDir, "project");
      const dependencies = Layer.mergeAll(
        ServerConfig.layerTest(baseDir, baseDir),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(origin.environmentId),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed(id === "author" ? liveThreadShell(id, { activeRunId: null }) : null),
        }),
        Layer.mock(Project.ProjectService)({
          getById: (id) =>
            Effect.succeedSome({
              id,
              title: "CodeShip",
              workspaceRoot: projectRoot,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-12-30T09:00:00.000Z",
              updatedAt: "2026-12-30T09:00:00.000Z",
              deletedAt: null,
            }),
        }),
        Layer.mock(ProcessRunner.ProcessRunner)({
          run: ({ command, args, stdin, cwd }) => {
            if (command === "git") {
              expect(cwd).toBe(projectRoot);
              expect(args).toEqual(["remote", "get-url", "origin"]);
              if (gitTimeout)
                return Effect.fail(
                  new ProcessRunner.ProcessTimeoutError({
                    command,
                    argumentCount: 3,
                    timeoutMs: 5000,
                  }),
                );
            } else {
              calls.push(JSON.parse(stdin ?? ""));
            }
            return Effect.succeed({
              code: ChildProcessSpawner.ExitCode(command === "git" ? 0 : verifierExit),
              timedOut: false,
              stdout: command === "git" ? "https://github.com/Example/CodeShip.git" : "approved",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            });
          },
        }),
      );
      const peer = yield* servePeer(origin, Layer.empty, landingReviewRoute).pipe(
        Effect.provide(LandingReview.layer.pipe(Layer.provide(dependencies))),
      );
      const pairing = yield* peer.auth.issuePairingCredential({
        access: "auto",
        purpose: "peer-link",
      });
      yield* runCli([
        "environment",
        "link",
        peer.url,
        "--access",
        "auto",
        "--pairing-code",
        pairing.credential,
        "--base-dir",
        baseDir,
      ]);
      const host = (yield* fs.readFileString(environmentIdPath)).trim();
      const request = {
        host,
        origin: "source",
        run: "run",
        challenge: "7e13f6c1-c0fc-4681-8382-92093f567221",
        repository: "1c643963345ee9284938d06857fc962a8e6041cf291607dd4e07add715299cdf",
        threadId: "author",
        taskId: "review",
        reviewer: "codex",
        round: 2,
        dispatchRound: 1,
        item: "AB#23400",
        base: "b".repeat(40),
        reviewBase: "b".repeat(40),
        head: "c".repeat(40),
        tree: "d".repeat(40),
        oldMain: "b".repeat(40),
        newMain: "c".repeat(40),
        candidateTree: "d".repeat(40),
      };
      const read = (
        input: Omit<typeof request, "dispatchRound"> & { dispatchRound: number | null },
      ) => runCli(["environment", "landing-review", JSON.stringify(input), "--base-dir", baseDir]);
      yield* read(request);
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toEqual({
        request,
        verdict: "approved",
      });
      yield* read({ ...request, host: "another" }).pipe(Effect.flip);
      expect((yield* TestConsole.errorLines).at(-1)).toContain(
        "landing-review: review link refused",
      );
      yield* read({ ...request, origin: "unknown" }).pipe(Effect.flip);
      expect((yield* TestConsole.errorLines).at(-1)).toContain(
        "landing-review: review origin unlinked",
      );
      yield* read({ ...request, repository: "a".repeat(64) });
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1))).verdict).toBe(
        "wrong repository",
      );
      yield* read({ ...request, threadId: "unknown" });
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1))).verdict).toBe(
        "wrong review task",
      );
      const untagged = {
        ...request,
        dispatchRound: null,
        item: `commit:${request.head.slice(0, 12)}`,
      };
      yield* read(untagged);
      expect(calls).toEqual([
        expect.objectContaining({ request, worktree: projectRoot }),
        expect.objectContaining({ request: untagged, worktree: projectRoot }),
      ]);
      verifierExit = 1;
      yield* read(request);
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1))).verdict).toBe(
        "review verifier failed",
      );
      gitTimeout = true;
      yield* read(request);
      expect(JSON.parse(String((yield* TestConsole.logLines).at(-1))).verdict).toBe(
        "review service unavailable",
      );
      yield* fs.writeFileString(settingsPath, JSON.stringify({ linkedEnvironmentsEnabled: false }));
      yield* read(request).pipe(Effect.flip);
      expect((yield* TestConsole.errorLines).at(-1)).toContain(
        "landing-review: review link disabled",
      );
    }),
  ).pipe(Effect.provide(Layer.mergeAll(layerCliRuntime, TestConsole.layer))),
);

it.effect(
  "reads current shared task activity from only the named peers without printing their prompts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "task-activity-" });
        const { settingsPath } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
        yield* fs.makeDirectory(NodePath.dirname(settingsPath), { recursive: true });
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({ linkedEnvironmentsEnabled: true }),
        );
        const toolkit = Toolkit.make(OrchestratorToolkit.tools.t3_shared_task_activity);
        const inputs: unknown[] = [];
        const stamp = "2026-12-12T06:38:32.510Z";
        const handlers = McpToolAccess.toLayer(toolkit, {
          t3_shared_task_activity: McpToolAccess.reads((input) => {
            inputs.push(input);
            if (input.scheduledTaskId === "refused") {
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "private diagnostic",
                }),
              );
            }
            return Effect.succeed({
              activity:
                input.scheduledTaskId === "shared-task"
                  ? {
                      lastRunAt: null,
                      lastSkippedAt: stamp,
                      checkStartedAt: "2026-12-12T06:39:34.000Z",
                    }
                  : null,
            });
          }),
        });
        const http = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
        const peer = yield* servePeer(
          descriptorOf("peer-one", "Peer"),
          McpHttpServer.toolkitRegistration(toolkit, handlers).pipe(
            Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
            Layer.provide(Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({})),
          ),
        ).pipe(Effect.provideContext(http));
        const code = yield* peer.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        });
        yield* runCli([
          "environment",
          "link",
          peer.url,
          "--access",
          "auto",
          "--pairing-code",
          code.credential,
          "--base-dir",
          baseDir,
        ]);
        const send = yield* FetchHttpClient.Fetch;
        const requests: string[] = [];
        const countRequests: typeof fetch = async (input, init) => {
          const response = await send(input, init);
          if (new URL(input instanceof Request ? input.url : input).pathname === "/mcp") {
            if (init?.method === "DELETE") requests.push(`DELETE ${response.status}`);
            else if (init?.body instanceof Uint8Array) {
              const rpc: { method: string } = JSON.parse(new TextDecoder().decode(init.body));
              requests.push(rpc.method);
            }
          }
          return response;
        };
        const runCheck = (task: string, peerId = "peer-one") =>
          runCli([
            "environment",
            "task-status",
            task,
            "--peer",
            peerId,
            "--peer",
            "unlinked",
            "--base-dir",
            baseDir,
          ]).pipe(Effect.provideService(FetchHttpClient.Fetch, countRequests));
        const check = (task: string) =>
          Effect.gen(function* () {
            const start = (yield* TestConsole.logLines).length;
            yield* runCheck(task);
            const lines = (yield* TestConsole.logLines).slice(start);
            expect(lines).toHaveLength(1);
            const result: unknown = JSON.parse(String(lines[0]));
            return result;
          });
        expect(yield* check("shared-task")).toEqual([
          {
            environmentId: "peer-one",
            status: "ok",
            lastRunAt: null,
            lastSkippedAt: stamp,
            checkStartedAt: "2026-12-12T06:39:34.000Z",
          },
          { environmentId: "unlinked", status: "unavailable" },
        ]);
        expect(yield* check("missing")).toEqual([
          { environmentId: "peer-one", status: "missing" },
          { environmentId: "unlinked", status: "unavailable" },
        ]);
        const oneCheck = ["initialize", "notifications/initialized", "tools/call", "DELETE 204"];
        expect(requests).toEqual([...oneCheck, ...oneCheck]);
        expect(yield* check("refused")).toEqual([
          { environmentId: "peer-one", status: "unavailable" },
          { environmentId: "unlinked", status: "unavailable" },
        ]);
        expect(inputs).toEqual([
          { scheduledTaskId: "shared-task" },
          { scheduledTaskId: "missing" },
          { scheduledTaskId: "refused" },
        ]);
        expect(requests.slice(2 * oneCheck.length)).toEqual(oneCheck);
        expect(yield* runCheck(" ").pipe(Effect.flip)).toMatchObject({ _tag: "ShowHelp" });
        expect(yield* runCheck("shared-task", " ").pipe(Effect.flip)).toMatchObject({
          _tag: "ShowHelp",
        });
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({ linkedEnvironmentsEnabled: false }),
        );
        const disabled = yield* runCheck("shared-task").pipe(Effect.flip);
        expect(disabled).toMatchObject({ _tag: "EnvironmentLinkUsageError" });
        expect(requests).toHaveLength(3 * oneCheck.length);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerCliRuntime, TestConsole.layer))),
);

const expiresAt = DateTime.makeUnsafe("2027-01-01T00:00:00.000Z");

describe("environment link output", () => {
  it("says a new link is for agents only and not in the app's machine list", () => {
    const out = formatLinked({
      environmentId: EnvironmentId.make("env-box"),
      label: "Box",
      urls: ["https://box.example.ts.net"],
      access: "auto",
      linkedAt: expiresAt,
      expiresAt,
      lastReachedAt: null,
      lastError: null,
    });
    expect(out).toContain("Linked Box");
    expect(out).toContain(PEER_LINK_AGENTS_ONLY_NOTE);
  });

  it.each([
    [{ status: "not_linked", message: "Linked environments are off there." }, "Run `t3"],
    [
      { status: "unconfirmed", message: "Box may have linked back, but its answer was lost." },
      "If it has no link to this machine, run `t3",
    ],
  ] as const)("tells the user how to link back from there when Box did not: %j", (back, next) => {
    const out = formatLinked({
      environmentId: EnvironmentId.make("env-box"),
      label: "Box",
      urls: ["https://box.example.ts.net"],
      access: "full-access",
      linkedAt: expiresAt,
      expiresAt,
      lastReachedAt: null,
      lastError: null,
      back,
    });
    expect(out).toContain(`${back.message}\n${next} environment link\` on Box`);
  });

  it("says the same under a list of links, and not under an empty one", () => {
    const listed = formatLinks([
      {
        environmentId: EnvironmentId.make("env-box"),
        label: "Box",
        urls: ["https://box.example.ts.net"],
        access: "auto",
        linkedAt: expiresAt,
        expiresAt,
        lastReachedAt: null,
        lastError: null,
        status: "reachable",
      },
    ]);
    expect(listed).toContain(PEER_LINK_AGENTS_ONLY_NOTE);
    expect(formatLinks([])).toBe("No linked environments.\n");
  });

  it.each([null, "warning"] as const)(
    "names a version this one cannot read once, with the last error %s",
    (lastError) => {
      const warning =
        "Box runs T3.CodeShip 0.0.1, older than 0.0.2 here. Update T3.CodeShip on Box.";
      const listed = formatLinks([
        {
          environmentId: EnvironmentId.make("env-box"),
          label: "Box",
          urls: ["https://box.example.ts.net"],
          access: "auto",
          linkedAt: expiresAt,
          expiresAt,
          lastReachedAt: null,
          lastError: lastError === null ? null : warning,
          status: "reachable",
          versionWarning: warning,
        },
      ]);
      expect(listed.split(warning)).toHaveLength(2);
    },
  );
});
