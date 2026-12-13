import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, afterEach, describe, expect, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";
import {
  VcsProcessExitError,
  VcsProcessOutputReadError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";

import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { processOutput } from "@t3tools/source-control-testing/TestSourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { AzureCliInstallLocation, type AzureCliInstall } from "./azureCliLauncher.ts";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import { primaryRemoteUrl, scopeAzureCliArgs } from "./AzureDevOpsCli.ts";

const mockRun = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>();

// The CLI layer is exercised on a host that spawns `az` itself, so the launcher upgrade stays out of these assertions.
const layerSupport = Layer.mergeAll(
  TestSourceControlHost.layer({
    // No remotes: these cases leave `--detect true` to az.
    process: {
      run: (input) =>
        input.command === "git" ? Effect.succeed(processOutput("")) : mockRun(input),
    },
  }),
  NodeServices.layer,
  Layer.succeed(HostProcess.Platform, "linux"),
);
const layer = Layer.mergeAll(AzureDevOpsCli.layer.pipe(Layer.provide(layerSupport)), layerSupport);

afterEach(() => {
  mockRun.mockReset();
});

describe("AzureDevOpsCli.layer", () => {
  it.effect("parses pull request view output", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              pullRequestId: 42,
              title: "Add Azure provider",
              sourceRefName: "refs/heads/feature/source-control",
              targetRefName: "refs/heads/main",
              lastMergeSourceCommit: { commitId: "a".repeat(40) },
              status: "active",
              creationDate: "2026-01-02T00:00:00.000Z",
              closedDate: null,
              _links: {
                web: {
                  href: "https://dev.azure.com/acme/project/_git/repo/pullrequest/42",
                },
              },
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const result = yield* az.getPullRequest({
        cwd: "/repo",
        reference: "#42",
        // The selected remote numbers the pull request, whatever the checkout's primary remote.
        remoteUrl: "git@ssh.dev.azure.com:v3/acme/project/repo",
      });

      assert.strictEqual(result.number, 42);
      assert.strictEqual(result.title, "Add Azure provider");
      assert.strictEqual(result.url, "https://dev.azure.com/acme/project/_git/repo/pullrequest/42");
      assert.strictEqual(result.baseRefName, "main");
      assert.strictEqual(result.headRefName, "feature/source-control");
      assert.strictEqual(result.headSha, "a".repeat(40));
      assert.strictEqual(result.state, "open");
      assert.deepStrictEqual(result.updatedAt._tag, Option.some(1)._tag);
      const { classifyFailure, ...call } = mockRun.mock.calls.at(-1)?.[0] ?? {};
      assert.strictEqual(
        classifyFailure?.("Please run az login to setup account."),
        "authentication",
      );
      assert.strictEqual(
        classifyFailure?.("Please run 'az login' to setup account."),
        "authentication",
      );
      assert.strictEqual(
        classifyFailure?.("TF401180: The requested pull request was not found."),
        "not-found",
      );
      assert.strictEqual(
        classifyFailure?.(
          "ERROR: TF400733: The request has been canceled: Request was blocked due to exceeding usage of resource 'Global' in namespace 'User'.",
        ),
        "rate-limited",
      );
      assert.deepStrictEqual(call, {
        operation: "AzureDevOpsCli.execute",
        command: "az",
        args: [
          "repos",
          "pr",
          "show",
          "--detect",
          "false",
          "--id",
          "42",
          "--only-show-errors",
          "--output",
          "json",
          "--organization",
          "https://dev.azure.com/acme",
        ],
        cwd: "/repo",
        notFoundDetail: "Pull request not found.",
        timeoutMs: 30_000,
        concurrency: { key: "az", limit: 2 },
      });
      assert.strictEqual(result.isCrossRepository, false);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("marks a pull request from a fork as cross-repository", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              pullRequestId: 43,
              title: "From a fork",
              sourceRefName: "refs/heads/main",
              targetRefName: "refs/heads/main",
              status: "active",
              forkSource: { name: "refs/heads/main", repository: { name: "repo-fork" } },
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const result = yield* az.getPullRequest({ cwd: "/repo", reference: "43" });

      assert.strictEqual(result.isCrossRepository, true);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("builds a web URL when Azure returns only the pull request REST URL", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              pullRequestId: 863,
              title: "Fix Azure link",
              url: "https://dev.azure.com/saplyai/a8fe4088-ad76-4eda-aaaa-e3329713a097/_apis/git/repositories/16108a25-93a3-4eff-b77d-85e894ee0fe4/pullRequests/863",
              repository: {
                name: "CV-engine",
                project: {
                  name: "CV-engine",
                },
              },
              sourceRefName: "refs/heads/feature/azure-pr-link",
              targetRefName: "refs/heads/main",
              status: "active",
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const result = yield* az.getPullRequest({
        cwd: "/repo",
        reference: "863",
      });

      assert.strictEqual(
        result.url,
        "https://dev.azure.com/saplyai/CV-engine/_git/CV-engine/pullrequest/863",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reads repository clone URLs", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              name: "repo",
              webUrl: "https://dev.azure.com/acme/project/_git/repo",
              remoteUrl: "https://dev.azure.com/acme/project/_git/repo",
              sshUrl: "git@ssh.dev.azure.com:v3/acme/project/repo",
              project: {
                name: "project",
              },
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const result = yield* az.getRepositoryCloneUrls({
        cwd: "/repo",
        repository: "repo",
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "project/repo",
        url: "https://dev.azure.com/acme/project/_git/repo",
        sshUrl: "git@ssh.dev.azure.com:v3/acme/project/repo",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("looks up a project/repository path as that project's repository", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              name: "repo",
              webUrl: "https://dev.azure.com/acme/project/_git/repo",
              remoteUrl: "https://dev.azure.com/acme/project/_git/repo",
              sshUrl: "git@ssh.dev.azure.com:v3/acme/project/repo",
              project: { name: "project" },
            }),
          ),
        ),
      );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* az.getRepositoryCloneUrls({ cwd: "/somewhere", repository: "project/repo" });

      assert.deepStrictEqual(mockRun.mock.calls.at(-1)?.[0].args, [
        "repos",
        "show",
        "--detect",
        "true",
        "--repository",
        "repo",
        "--project",
        "project",
        "--only-show-errors",
        "--output",
        "json",
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("percent-encodes the source branch while preserving recognized ref prefixes", () =>
    Effect.gen(function* () {
      mockRun.mockReturnValueOnce(Effect.succeed(processOutput("[]")));

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      yield* az.listPullRequests({
        cwd: "/somewhere",
        headSelector: "user/feat/1-(#2)-slug",
        state: "open",
      });

      const args = mockRun.mock.calls.at(-1)?.[0].args ?? [];
      assert.strictEqual(args[args.indexOf("--source-branch") + 1], "user%2Ffeat%2F1-(%232)-slug");

      for (const prefix of ["refs/heads/", "refs/pull/", "refs/tags/"]) {
        mockRun.mockReturnValueOnce(Effect.succeed(processOutput("[]")));
        yield* az.listPullRequests({
          cwd: "/somewhere",
          headSelector: "fallback",
          source: { refName: `${prefix}user/feat/1-(#2)-slug` },
          state: "open",
        });

        const refArgs = mockRun.mock.calls.at(-1)?.[0].args ?? [];
        assert.strictEqual(
          refArgs[refArgs.indexOf("--source-branch") + 1],
          `${prefix}user%2Ffeat%2F1-(%232)-slug`,
        );
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("sends a title that looks like `@path` as text, not as a file for az to read", () =>
    Effect.gen(function* () {
      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      for (const title of ["@notes.txt", "a=@notes.txt"]) {
        mockRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
        yield* az.createPullRequest({
          cwd: "/somewhere",
          baseBranch: "main",
          headSelector: "feature",
          title,
          bodyFile: "/tmp/body.md",
        });

        // az replaces an argument that starts with `@`, or whose text after the first `=` does, with that file's contents.
        const fileReads = (mockRun.mock.calls.at(-1)?.[0].args ?? []).flatMap((arg) => {
          const value = arg.startsWith("@") ? arg : arg.slice(arg.indexOf("=") + 1);
          return (arg.startsWith("@") || arg.includes("=")) && value.startsWith("@")
            ? [value.slice(1)]
            : [];
        });
        expect(fileReads).not.toContain("notes.txt");
        expect(mockRun.mock.calls.at(-1)?.[0].stdin).toBe(
          title.startsWith("@") ? title : undefined,
        );
        // az expands a separate `@file` value a second time, so a body of `@notes.txt` read notes.txt.
        expect(mockRun.mock.calls.at(-1)?.[0].args).toContain("--description=@/tmp/body.md");
      }

      mockRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));
      yield* az.createPullRequest({
        cwd: "/somewhere",
        baseBranch: "main",
        headSelector: "feature",
        title: "Draft",
        bodyFile: "/tmp/body.md",
        draft: true,
      });
      expect(mockRun.mock.calls.at(-1)?.[0].args.join(" ")).toContain("--draft true");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves VCS causes without copying upstream details into messages", () =>
    Effect.gen(function* () {
      const cause = new VcsProcessExitError({
        operation: "AzureDevOpsCli.execute",
        command: "az repos list --organization sensitive-upstream-detail",
        cwd: "/repo",
        exitCode: 1,
        detail: "sensitive-upstream-detail",
      });
      mockRun.mockReturnValueOnce(Effect.fail(cause));

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* az.execute({ cwd: "/repo", args: ["repos", "list"] }).pipe(Effect.flip);

      assert.instanceOf(error, AzureDevOpsCli.AzureDevOpsCommandFailedError);
      assert.strictEqual(error.operation, "execute");
      assert.strictEqual(error.command, "az");
      assert.strictEqual(error.cwd, "/repo");
      assert.strictEqual(error.argumentCount, 2);
      assert.strictEqual(error.detail, "Azure DevOps CLI command failed.");
      assert.strictEqual(error.cause, cause);
      assert.equal(error.message.includes("sensitive-upstream-detail"), false);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not report a missing working directory as a missing Azure CLI", () =>
    Effect.gen(function* () {
      const cwd = "/missing/repo";
      const platformCause = PlatformError.systemError({
        _tag: "NotFound",
        module: "ChildProcess",
        method: "spawn",
        syscall: "chdir",
        pathOrDescriptor: cwd,
      });
      const cause = new VcsProcessSpawnError({
        operation: "AzureDevOpsCli.execute",
        command: "az",
        cwd,
        argumentCount: 2,
        cause: platformCause,
      });
      mockRun.mockReturnValueOnce(Effect.fail(cause));

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* az.execute({ cwd, args: ["repos", "list"] }).pipe(Effect.flip);

      assert.instanceOf(error, AzureDevOpsCli.AzureDevOpsCommandFailedError);
      assert.strictEqual(error.cwd, cwd);
      assert.strictEqual(error.cause, cause);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves rate-limit failures as a distinct error", () =>
    Effect.gen(function* () {
      const cause = new VcsProcessExitError({
        operation: "AzureDevOpsCli.execute",
        command: "az",
        cwd: "/repo",
        argumentCount: 2,
        exitCode: 1,
        detail: "API rate limit exceeded.",
        failureKind: "rate-limited",
      });
      mockRun.mockReturnValueOnce(Effect.fail(cause));

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* az.execute({ cwd: "/repo", args: ["repos", "list"] }).pipe(Effect.flip);

      assert.instanceOf(error, AzureDevOpsCli.AzureDevOpsCliRateLimitError);
      assert.strictEqual(error.cause, cause);
    }).pipe(Effect.provide(layer)),
  );

  const genericLoginPrompt =
    "Before you can run Azure DevOps commands, you need to run the login command(az login if using AAD/MSA identity else az devops login if using PAT token) to setup credentials.  Please see https://aka.ms/azure-devops-cli-auth for more information.";
  const singleTenantAccounts = processOutput(
    JSON.stringify([{ tenantId: "tenant-1", isDefault: true, cloudName: "AzureCloud" }]),
  );
  const multiTenantAccounts = processOutput(
    JSON.stringify([
      { tenantId: "tenant-1", isDefault: true, cloudName: "AzureCloud" },
      { tenantId: "tenant-2", isDefault: false, cloudName: "AzureCloud" },
    ]),
  );
  const failedOutput = (stderr: string) =>
    processOutput("", { exitCode: ChildProcessSpawner.ExitCode(1), stderr });
  const isVcsProcessExitError = Schema.is(VcsProcessExitError);

  const failAzExit = (
    input: SourceControlHost.SourceControlProcessInput,
    stderr: string,
    fallbackKind: "authentication" | "command-failed" = "command-failed",
  ) =>
    Effect.fail(
      VcsProcessExitError.fromProcessExit(
        {
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          argumentCount: input.args.length,
        },
        { exitCode: 1, stderr, stderrTruncated: false },
        input.classifyFailure?.(stderr) ?? fallbackKind,
      ),
    );

  it.effect.each([
    {
      name: "DNS resolution failure",
      stderr:
        "The command failed with an unexpected error. Here is the traceback:\n" +
        "requests.exceptions.ConnectionError: HTTPSConnectionPool(host='login.microsoftonline.com', port=443): " +
        "Max retries exceeded with url: /tenant/oauth2/v2.0/token (Caused by NameResolutionError(" +
        "\"HTTPSConnection(host='login.microsoftonline.com', port=443): Failed to resolve 'login.microsoftonline.com' " +
        '([Errno 8] nodename nor servname provided, or not known)"))',
    },
    {
      name: "proxy connection refused",
      stderr:
        "requests.exceptions.ProxyError: HTTPSConnectionPool(host='login.microsoftonline.com', port=443): " +
        "Max retries exceeded with url: /tenant/v2.0/.well-known/openid-configuration " +
        "(Caused by ProxyError('Unable to connect to proxy', NewConnectionError('[Errno 61] Connection refused')))",
    },
    {
      name: "Windows DNS lookup failure",
      stderr:
        "NewConnectionError: Failed to establish a new connection: [Errno 11001] getaddrinfo failed",
    },
    {
      name: "Windows WAM broker offline status",
      stderr:
        "ERROR: No network available. Status: ResponseStatus.Status_NoNetwork, Error code: 0, Tag: 12345\n" +
        "Run the command below to authenticate interactively; additional arguments may be added as needed:\n" +
        "az logout\naz login",
    },
    {
      name: "Requests 502 Bad Gateway",
      stderr:
        "502 Server Error: Bad Gateway for url: https://login.microsoftonline.com/tenant/oauth2/v2.0/token",
    },
    {
      name: "Requests 503 Service Unavailable",
      stderr:
        "503 Server Error: Service Unavailable for url: https://login.microsoftonline.com/tenant/oauth2/v2.0/token",
    },
    {
      name: "Requests 504 Gateway Timeout",
      stderr:
        "504 Server Error: Gateway Timeout for url: https://login.microsoftonline.com/tenant/oauth2/v2.0/token",
    },
    {
      name: "Requests 429 Too Many Requests",
      stderr:
        "429 Client Error: Too Many Requests for url: https://login.microsoftonline.com/tenant/oauth2/v2.0/token",
    },
    {
      name: "Entra transient outage AADSTS90033",
      stderr:
        "ERROR: AADSTS90033: A transient error has occurred. Please try again.\n" +
        "Run the command below to authenticate interactively:\naz logout\naz login",
    },
    {
      name: "inconclusive stderr without positive auth evidence",
      stderr: "ERROR: Unexpected internal failure while loading SSL certificates.",
    },
  ])("treats transient or inconclusive token refresh ($name) as command failure", ({ stderr }) =>
    Effect.gen(function* () {
      mockRun
        .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
        .mockReturnValueOnce(Effect.succeed(singleTenantAccounts))
        .mockReturnValueOnce(Effect.succeed(failedOutput(stderr)));

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* az
        .execute({ cwd: "/repo", args: ["repos", "pr", "show", "--id", "115"] })
        .pipe(Effect.flip);

      assert.instanceOf(error, AzureDevOpsCli.AzureDevOpsCommandFailedError);
      assert.strictEqual(mockRun.mock.calls.length, 3);
      assert.deepStrictEqual(mockRun.mock.calls[1]?.[0].args, [
        "account",
        "list",
        "--all",
        "--query",
        "[].{tenantId:tenantId,isDefault:isDefault,cloudName:cloudName}",
        "--only-show-errors",
        "--output",
        "json",
      ]);
      const probeCall = mockRun.mock.calls[2]?.[0];
      assert.deepStrictEqual(probeCall?.args, [
        "account",
        "get-access-token",
        "--resource",
        "499b84ac-1321-427f-aa17-267ca6975798",
        "--only-show-errors",
        "--output",
        "none",
      ]);
      assert.strictEqual(probeCall?.allowNonZeroExit, true);
      assert.deepStrictEqual(probeCall?.concurrency, AzureDevOpsCli.AZ_PROCESS_CONCURRENCY);
      assert.isTrue(isVcsProcessExitError(error.cause));
      if (isVcsProcessExitError(error.cause)) {
        assert.strictEqual(error.cause.failureKind, "command-failed");
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    {
      name: "timeout during token probe",
      phase: "token" as const,
      makeError: (input: SourceControlHost.SourceControlProcessInput) =>
        new VcsProcessTimeoutError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          argumentCount: input.args.length,
          timeoutMs: 30_000,
        }),
    },
    {
      name: "output read failure during token probe",
      phase: "token" as const,
      makeError: (input: SourceControlHost.SourceControlProcessInput) =>
        new VcsProcessOutputReadError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          argumentCount: input.args.length,
          stream: "stderr",
          cause: new Error("stream broken"),
        }),
    },
    {
      name: "output read failure during account list probe",
      phase: "accounts" as const,
      makeError: (input: SourceControlHost.SourceControlProcessInput) =>
        new VcsProcessOutputReadError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          argumentCount: input.args.length,
          stream: "stdout",
          cause: new Error("stream broken"),
        }),
    },
  ])("preserves typed probe failures ($name) as command failure causes", ({ phase, makeError }) =>
    Effect.gen(function* () {
      let probeError: VcsProcessTimeoutError | VcsProcessOutputReadError | undefined;
      mockRun.mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt));
      if (phase === "accounts") {
        mockRun.mockImplementationOnce((input) => {
          probeError = makeError(input);
          return Effect.fail(probeError);
        });
      } else {
        mockRun
          .mockReturnValueOnce(Effect.succeed(singleTenantAccounts))
          .mockImplementationOnce((input) => {
            probeError = makeError(input);
            return Effect.fail(probeError);
          });
      }

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* az
        .execute({ cwd: "/repo", args: ["repos", "pr", "show", "--id", "115"] })
        .pipe(Effect.flip);

      assert.instanceOf(error, AzureDevOpsCli.AzureDevOpsCommandFailedError);
      assert.strictEqual(error.cause, probeError);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "probes non-default tenants and organization reachability before calling multi-tenant failures unauthenticated",
    () =>
      Effect.gen(function* () {
        const az = yield* AzureDevOpsCli.AzureDevOpsCli;
        const orgArgs = [
          "repos",
          "pr",
          "show",
          "--id",
          "115",
          "--organization",
          "https://dev.azure.com/acme",
        ];

        // Default tenant cached valid, org tenant offline during refresh -> transient.
        mockRun
          .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
          .mockReturnValueOnce(Effect.succeed(multiTenantAccounts))
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(
            Effect.succeed(
              failedOutput("NameResolutionError: Failed to resolve 'login.microsoftonline.com'"),
            ),
          );
        const secondTenantOffline = yield* az
          .execute({ cwd: "/repo", args: orgArgs })
          .pipe(Effect.flip);
        assert.instanceOf(secondTenantOffline, AzureDevOpsCli.AzureDevOpsCommandFailedError);
        assert.include(mockRun.mock.calls[3]?.[0].args ?? [], "--tenant=tenant-2");

        // Both tenants cached valid, org probe offline -> transient.
        mockRun.mockReset();
        mockRun
          .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
          .mockReturnValueOnce(Effect.succeed(multiTenantAccounts))
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(
            Effect.succeed(
              failedOutput(
                "503 Server Error: Service Unavailable for url: https://dev.azure.com/acme/_apis/projects",
              ),
            ),
          );
        const orgOffline = yield* az.execute({ cwd: "/repo", args: orgArgs }).pipe(Effect.flip);
        assert.instanceOf(orgOffline, AzureDevOpsCli.AzureDevOpsCommandFailedError);
        assert.deepStrictEqual(mockRun.mock.calls[4]?.[0].args, [
          "rest",
          "--method",
          "get",
          "--url",
          "https://dev.azure.com/acme/_apis/projects?%24top=1&api-version=7.1",
          "--resource",
          "499b84ac-1321-427f-aa17-267ca6975798",
          "--headers",
          "X-TFS-FedAuthRedirect=Suppress",
          "--only-show-errors",
          "--output",
          "none",
        ]);

        // Both tenants cached valid, org probe recovers (exit 0) -> transient, not signed out.
        mockRun.mockReset();
        mockRun
          .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
          .mockReturnValueOnce(Effect.succeed(multiTenantAccounts))
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(Effect.succeed(processOutput("")));
        const orgRecovered = yield* az.execute({ cwd: "/repo", args: orgArgs }).pipe(Effect.flip);
        assert.instanceOf(orgRecovered, AzureDevOpsCli.AzureDevOpsCommandFailedError);

        // Both tenants cached valid, reachable org rejects default tenant (401) while `az devops`
        // succeeds via non-default tenant (brief blip cleared) -> transient, not signed out.
        mockRun.mockReset();
        mockRun
          .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
          .mockReturnValueOnce(Effect.succeed(multiTenantAccounts))
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(
            Effect.succeed(
              failedOutput(
                'Unauthorized({"message":"TF400813: The user is not authorized to access this resource."})',
              ),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(processOutput("")));
        const orgNonDefaultRecovered = yield* az
          .execute({ cwd: "/repo", args: orgArgs })
          .pipe(Effect.flip);
        assert.instanceOf(orgNonDefaultRecovered, AzureDevOpsCli.AzureDevOpsCommandFailedError);
        assert.deepStrictEqual(mockRun.mock.calls[5]?.[0].args, [
          "devops",
          "project",
          "list",
          "--organization",
          "https://dev.azure.com/acme",
          "--top",
          "1",
          "--detect",
          "false",
          "--only-show-errors",
          "--output",
          "none",
        ]);

        // Both tenants cached valid, reachable org rejects default tenant AND `az devops` still
        // rejects every tenant -> authentication error.
        mockRun.mockReset();
        mockRun
          .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
          .mockReturnValueOnce(Effect.succeed(multiTenantAccounts))
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(
            Effect.succeed(
              failedOutput(
                'Unauthorized({"message":"TF400813: The user is not authorized to access this resource."})',
              ),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(failedOutput(genericLoginPrompt)));
        const orgRejected = yield* az.execute({ cwd: "/repo", args: orgArgs }).pipe(Effect.flip);
        assert.instanceOf(orgRejected, AzureDevOpsCli.AzureDevOpsCliAuthenticationError);

        // Default tenant valid, non-default tenant revoked, reachable org rejects default tenant ->
        // authentication error without needing a second devops probe.
        mockRun.mockReset();
        mockRun
          .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
          .mockReturnValueOnce(Effect.succeed(multiTenantAccounts))
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(
            Effect.succeed(
              failedOutput("ERROR: AADSTS700082: The refresh token has expired (invalid_grant)."),
            ),
          )
          .mockReturnValueOnce(
            Effect.succeed(
              failedOutput(
                "ERROR: 401 Client Error: Unauthorized for url: https://dev.azure.com/acme/_apis/projects",
              ),
            ),
          );
        const defaultOnlyRejected = yield* az
          .execute({ cwd: "/repo", args: orgArgs })
          .pipe(Effect.flip);
        assert.instanceOf(defaultOnlyRejected, AzureDevOpsCli.AzureDevOpsCliAuthenticationError);
        assert.strictEqual(mockRun.mock.calls.length, 5);

        // Default tenant revoked, non-default tenant valid, org unreachable -> checks org without
        // default-tenant auth header and stays transient.
        mockRun.mockReset();
        mockRun
          .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
          .mockReturnValueOnce(Effect.succeed(multiTenantAccounts))
          .mockReturnValueOnce(
            Effect.succeed(
              failedOutput("ERROR: AADSTS700082: The refresh token has expired (invalid_grant)."),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(processOutput("")))
          .mockReturnValueOnce(
            Effect.succeed(
              failedOutput(
                "requests.exceptions.ConnectionError: HTTPSConnectionPool(host='dev.azure.com', port=443): Max retries exceeded",
              ),
            ),
          );
        const nonDefaultOrgOffline = yield* az
          .execute({ cwd: "/repo", args: orgArgs })
          .pipe(Effect.flip);
        assert.instanceOf(nonDefaultOrgOffline, AzureDevOpsCli.AzureDevOpsCommandFailedError);
        assert.include(mockRun.mock.calls[4]?.[0].args ?? [], "--skip-authorization-header");

        // Valid token with no organization URL available stays inconclusive -> transient.
        mockRun.mockReset();
        mockRun
          .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
          .mockReturnValueOnce(Effect.succeed(singleTenantAccounts))
          .mockReturnValueOnce(Effect.succeed(processOutput("")));
        const noOrgUrl = yield* az
          .execute({ cwd: "/repo", args: ["repos", "pr", "show", "--id", "115"] })
          .pipe(Effect.flip);
        assert.instanceOf(noOrgUrl, AzureDevOpsCli.AzureDevOpsCommandFailedError);
      }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    {
      name: "genuinely signed out (empty account list)",
      accounts: processOutput("[]"),
      tokenStderr: null,
    },
    {
      name: "signed-out token probe",
      accounts: singleTenantAccounts,
      tokenStderr: "Please run 'az login' to setup account.\n",
    },
    {
      name: "expired refresh token (AADSTS700082 / invalid_grant)",
      accounts: singleTenantAccounts,
      tokenStderr:
        "ERROR: AADSTS700082: The refresh token has expired due to inactivity (invalid_grant).\n" +
        "Run the command below to authenticate interactively:\naz logout\naz login\n",
    },
    {
      name: "MFA / conditional access required",
      accounts: singleTenantAccounts,
      tokenStderr:
        "ERROR: AADSTS50076: Due to a configuration change made by your administrator, you must use multi-factor authentication (interaction_required).\n",
    },
    {
      name: "user missing from MSAL cache",
      accounts: singleTenantAccounts,
      tokenStderr: "User 'alice@example.com' does not exist in MSAL token cache. Run `az login`.\n",
    },
    {
      name: "empty MSAL cache",
      accounts: singleTenantAccounts,
      tokenStderr:
        "ERROR: Can't find token from MSAL cache.\nTo re-authenticate, please run:\naz login\n",
    },
  ])(
    "keeps authentication classification when verification positively confirms $name",
    ({ accounts, tokenStderr }) =>
      Effect.gen(function* () {
        mockRun
          .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
          .mockReturnValueOnce(Effect.succeed(accounts));
        if (tokenStderr !== null) {
          mockRun.mockReturnValueOnce(Effect.succeed(failedOutput(tokenStderr)));
        }

        const az = yield* AzureDevOpsCli.AzureDevOpsCli;
        const error = yield* az
          .execute({ cwd: "/repo", args: ["repos", "pr", "show", "--id", "115"] })
          .pipe(Effect.flip);

        assert.instanceOf(error, AzureDevOpsCli.AzureDevOpsCliAuthenticationError);
        assert.strictEqual(mockRun.mock.calls.length, tokenStderr === null ? 2 : 3);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("shares one concurrent verification across simultaneous failing reads", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const releaseProbe = yield* Deferred.make<void>();
      let accountListCalls = 0;
      let tokenProbeCalls = 0;
      mockRun.mockImplementation((input) => {
        if (input.args[0] === "account" && input.args[1] === "list") {
          accountListCalls += 1;
          return Deferred.succeed(probeStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseProbe)),
            Effect.as(singleTenantAccounts),
          );
        }
        if (input.args[0] === "account" && input.args[1] === "get-access-token") {
          tokenProbeCalls += 1;
          return Effect.succeed(
            failedOutput("NameResolutionError: Failed to resolve 'login.microsoftonline.com'"),
          );
        }
        return failAzExit(input, genericLoginPrompt);
      });

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const args = [
        "repos",
        "pr",
        "show",
        "--id",
        "115",
        "--organization",
        "https://dev.azure.com/acme",
      ];
      const first = yield* Effect.forkChild(az.execute({ cwd: "/repo", args }).pipe(Effect.flip));
      yield* Deferred.await(probeStarted);
      const second = yield* Effect.forkChild(az.execute({ cwd: "/repo", args }).pipe(Effect.flip));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(releaseProbe, undefined);

      const [firstError, secondError] = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
      assert.instanceOf(firstError, AzureDevOpsCli.AzureDevOpsCommandFailedError);
      assert.instanceOf(secondError, AzureDevOpsCli.AzureDevOpsCommandFailedError);
      assert.strictEqual(accountListCalls, 1);
      assert.strictEqual(tokenProbeCalls, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not probe token refresh for az account, az rest, or direct 401 failures", () =>
    Effect.gen(function* () {
      mockRun.mockImplementationOnce((input) =>
        failAzExit(input, "Please run 'az login' to setup account.\n"),
      );
      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const accountError = yield* az
        .execute({ cwd: "/repo", args: ["account", "show"] })
        .pipe(Effect.flip);
      assert.instanceOf(accountError, AzureDevOpsCli.AzureDevOpsCliAuthenticationError);
      assert.strictEqual(mockRun.mock.calls.length, 1);

      mockRun.mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt));
      const restError = yield* az
        .execute({ cwd: "/repo", args: ["rest", "--url", "https://dev.azure.com/acme/_apis"] })
        .pipe(Effect.flip);
      assert.instanceOf(restError, AzureDevOpsCli.AzureDevOpsCliAuthenticationError);
      assert.strictEqual(mockRun.mock.calls.length, 2);

      mockRun.mockImplementationOnce((input) =>
        failAzExit(input, "HTTP 401 Unauthorized\n", "authentication"),
      );
      const unauthorizedError = yield* az
        .execute({ cwd: "/repo", args: ["repos", "pr", "show", "--id", "115"] })
        .pipe(Effect.flip);
      assert.instanceOf(unauthorizedError, AzureDevOpsCli.AzureDevOpsCliAuthenticationError);
      assert.strictEqual(mockRun.mock.calls.length, 3);
    }).pipe(Effect.provide(layer)),
  );
});

describe("azureCliInvocation", () => {
  const launcher = "C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd";
  const msi: AzureCliInstall = {
    interpreter: "C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\python.exe",
    installer: "MSI",
  };

  const invocationFor = (install: AzureCliInstall | undefined) =>
    AzureDevOpsCli.azureCliInvocation().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, { PATH: "C:\\tools" }),
      Effect.provideService(SpawnExecutableResolution, async () => launcher),
      Effect.provideService(AzureCliInstallLocation, () => install),
    );

  it.effect("runs the install's interpreter in UTF-8 mode", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* invocationFor(msi), {
        command: msi.interpreter,
        args: ["-X", "utf8", "-IBm", "azure.cli"],
        env: { AZ_INSTALLER: "MSI" },
      });
    }),
  );

  it.effect("keeps the launcher when the install is not recognized", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* invocationFor(undefined), {
        command: "az",
        args: [],
      });
    }),
  );

  it.effect("spawns az directly off Windows", () =>
    Effect.gen(function* () {
      const invocation = yield* AzureDevOpsCli.azureCliInvocation().pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
      );

      assert.deepStrictEqual(invocation, { command: "az", args: [] });
    }),
  );
});

describe("scopeAzureCliArgs", () => {
  const origin = "https://dev.azure.com/acme/Project/_git/Repo";
  const show = ["repos", "show", "--detect", "true"];

  it.each([
    [
      ["repos", "show"],
      ["--project=Project", "--repository=Repo"],
    ],
    [["repos", "create", "--name", "New"], ["--project=Project"]],
    [
      ["repos", "pr", "list"],
      ["--project=Project", "--repository=Repo"],
    ],
    [
      ["repos", "pr", "create"],
      ["--project=Project", "--repository=Repo"],
    ],
    [["repos", "pr", "show", "--id", "42"], []],
    [["devops", "invoke", "--area", "git"], []],
  ])("scopes %j to the commands' supported arguments", (command, scope) => {
    expect(scopeAzureCliArgs([...command, "--detect", "true"], origin)).toEqual([
      ...command,
      "--detect",
      "false",
      "--organization",
      "https://dev.azure.com/acme",
      ...scope,
    ]);
  });

  it.each([
    ["https://dev.azure.com/acme/My%20Project/_git/My%20Repo", "https://dev.azure.com/acme"],
    ["https://user@dev.azure.com/acme/My%20Project/_git/My%20Repo", "https://dev.azure.com/acme"],
    [
      "https://acme.visualstudio.com/DefaultCollection/My%20Project/_git/My%20Repo",
      "https://acme.visualstudio.com",
    ],
    ["https://acme.visualstudio.com/My%20Project/_git/My%20Repo", "https://acme.visualstudio.com"],
    ["git@ssh.dev.azure.com:v3/acme/My%20Project/My%20Repo", "https://dev.azure.com/acme"],
    ["ssh://git@ssh.dev.azure.com:22/v3/acme/My%20Project/My%20Repo", "https://dev.azure.com/acme"],
    ["git@vs-ssh.visualstudio.com:v3/acme/My%20Project/My%20Repo", "https://acme.visualstudio.com"],
  ])("reads the organization of %s", (url, organization) => {
    expect(scopeAzureCliArgs(show, url)).toEqual([
      "repos",
      "show",
      "--detect",
      "false",
      "--organization",
      organization,
      "--project=My Project",
      "--repository=My Repo",
    ]);
  });

  it("joins names starting with `-` to their options", () => {
    expect(
      scopeAzureCliArgs(
        ["repos", "pr", "list", "--detect", "true"],
        "https://dev.azure.com/acme/-Project/_git/-Repo",
      ),
    ).toEqual(expect.arrayContaining(["--project=-Project", "--repository=-Repo"]));
  });

  it("keeps the caller's project and repository", () => {
    for (const selection of [
      ["--project", "Chosen", "--repository", "Chosen"],
      ["-p", "Chosen", "-r", "Chosen"],
      ["--repository=Chosen", "--project", "Chosen"],
    ]) {
      expect(
        scopeAzureCliArgs(["repos", "show", ...selection, "--detect", "true"], origin),
      ).toEqual([
        "repos",
        "show",
        ...selection,
        "--detect",
        "false",
        "--organization",
        "https://dev.azure.com/acme",
      ]);
    }
  });

  it.each([
    [["account", "show", "--detect", "true"], origin],
    [["repos", "show"], origin],
    [["repos", "show", "--detect", "false"], origin],
    [["repos", "show", "--detect", "true", "--org", "https://dev.azure.com/explicit"], origin],
    [show, "https://github.com/acme/repo"],
    [show, "https://dev.azure.com/acme"],
    [show, "https://dev.azure.com/acme/%XX/_git/Repo"],
    [show, "git@ssh.dev.azure.com:v4/acme/Project/Repo"],
    [show, "git@vs-ssh.visualstudio.com:v3/acme.invalid/Project/Repo"],
    // az would replace the value with the contents of a local file.
    [show, "https://dev.azure.com/acme/Project/_git/%40.env"],
  ])("leaves %j to az when %s gives no scope", (args, url) => {
    expect(scopeAzureCliArgs(args, url)).toEqual(args);
  });
});

describe("primaryRemoteUrl", () => {
  const remotes = (...entries: ReadonlyArray<readonly [string, string]>) =>
    entries.map(([name, url]) => `${name}\t${url} (fetch)\n${name}\tpush-url (push)\n`).join("");
  const azure = (name: string) => [name, `https://dev.azure.com/${name}/P/_git/R`] as const;

  it.each([
    // Where T3 publishes the branch and creates its pull requests.
    [remotes(azure("upstream"), azure("origin")), azure("origin")[1]],
    [
      remotes(["github", "https://github.com/acme/repo"], azure("zebra"), azure("alpha")),
      azure("zebra")[1],
    ],
    // A non-Azure origin leaves detection to az rather than scoping another repository.
    [
      remotes(azure("upstream"), ["origin", "https://github.com/acme/repo"]),
      "https://github.com/acme/repo",
    ],
    [remotes(), null],
    [`origin\t${azure("origin")[1]} (fetch)`, null],
  ])("picks the scoping remote from %j", (output, url) => {
    expect(primaryRemoteUrl(output)).toBe(url);
  });
});
