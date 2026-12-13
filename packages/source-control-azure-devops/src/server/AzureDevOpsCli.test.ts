import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, afterEach, describe, expect, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";
import {
  VcsProcessExitError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";

import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { AzureCliInstallLocation, type AzureCliInstall } from "./azureCliLauncher.ts";
import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import { primaryRemoteUrl, scopeAzureCliArgs } from "./AzureDevOpsCli.ts";

const processOutput = (stdout: string): SourceControlHost.SourceControlProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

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
      probe: () =>
        Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(1),
          stdout: "",
          stderr:
            "The command failed with an unexpected error. Here is the traceback:\n" +
            "requests.exceptions.ConnectionError: HTTPSConnectionPool(host='login.microsoftonline.com', port=443): " +
            "Max retries exceeded with url: /tenant/oauth2/v2.0/token (Caused by NameResolutionError(" +
            "\"HTTPSConnection(host='login.microsoftonline.com', port=443): Failed to resolve 'login.microsoftonline.com' " +
            '([Errno 8] nodename nor servname provided, or not known)"))',
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
    },
    {
      name: "proxy connection refused",
      probe: () =>
        Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(1),
          stdout: "",
          stderr:
            "requests.exceptions.ProxyError: HTTPSConnectionPool(host='login.microsoftonline.com', port=443): " +
            "Max retries exceeded with url: /tenant/v2.0/.well-known/openid-configuration " +
            "(Caused by ProxyError('Unable to connect to proxy', NewConnectionError('[Errno 61] Connection refused')))",
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
    },
    {
      name: "Windows DNS lookup failure",
      probe: () =>
        Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(1),
          stdout: "",
          stderr:
            "NewConnectionError: Failed to establish a new connection: [Errno 11001] getaddrinfo failed",
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
    },
    {
      name: "Windows WAM broker offline status",
      probe: () =>
        Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(1),
          stdout: "",
          stderr:
            "ERROR: No network available. Status: ResponseStatus.Status_NoNetwork, Error code: 0, Tag: 12345\n" +
            "Run the command below to authenticate interactively; additional arguments may be added as needed:\n" +
            "az logout\naz login",
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
    },
    {
      name: "token refresh probe timeout",
      probe: (input: SourceControlHost.SourceControlProcessInput) =>
        Effect.fail(
          new VcsProcessTimeoutError({
            operation: input.operation,
            command: input.command,
            cwd: input.cwd,
            argumentCount: input.args.length,
            timeoutMs: 30_000,
          }),
        ),
    },
  ])("treats an offline MSAL token refresh ($name) as a transient command failure", ({ probe }) =>
    Effect.gen(function* () {
      mockRun
        .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
        .mockImplementationOnce((input) => probe(input));

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* az
        .execute({ cwd: "/repo", args: ["repos", "pr", "show", "--id", "115"] })
        .pipe(Effect.flip);

      assert.instanceOf(error, AzureDevOpsCli.AzureDevOpsCommandFailedError);
      assert.strictEqual(mockRun.mock.calls.length, 2);
      const probeCall = mockRun.mock.calls[1]?.[0];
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
      const isVcsProcessExitError = Schema.is(VcsProcessExitError);
      assert.isTrue(isVcsProcessExitError(error.cause));
      if (isVcsProcessExitError(error.cause)) {
        assert.strictEqual(error.cause.failureKind, "command-failed");
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    {
      name: "genuinely signed out",
      exitCode: 1,
      stderr: "Please run 'az login' to setup account.\n",
    },
    {
      name: "expired refresh token (AADSTS700082 / invalid_grant)",
      exitCode: 1,
      stderr:
        "ERROR: AADSTS700082: The refresh token has expired due to inactivity (invalid_grant).\n" +
        "Run the command below to authenticate interactively:\naz logout\naz login\n",
    },
    {
      name: "MFA / conditional access required",
      exitCode: 1,
      stderr:
        "ERROR: AADSTS50076: Due to a configuration change made by your administrator, you must use multi-factor authentication (interaction_required).\n",
    },
    {
      name: "user missing from MSAL cache",
      exitCode: 1,
      stderr: "User 'alice@example.com' does not exist in MSAL token cache. Run `az login`.\n",
    },
    {
      name: "empty MSAL cache",
      exitCode: 1,
      stderr:
        "ERROR: Can't find token from MSAL cache.\nTo re-authenticate, please run:\naz login\n",
    },
    {
      name: "valid default-tenant token while azext_devops still refuses org auth",
      exitCode: 0,
      stderr: "",
    },
  ])("keeps authentication classification when token probe shows $name", ({ exitCode, stderr }) =>
    Effect.gen(function* () {
      mockRun
        .mockImplementationOnce((input) => failAzExit(input, genericLoginPrompt))
        .mockReturnValueOnce(
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(exitCode),
            stdout: "",
            stderr,
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
        );

      const az = yield* AzureDevOpsCli.AzureDevOpsCli;
      const error = yield* az
        .execute({ cwd: "/repo", args: ["repos", "pr", "show", "--id", "115"] })
        .pipe(Effect.flip);

      assert.instanceOf(error, AzureDevOpsCli.AzureDevOpsCliAuthenticationError);
      assert.strictEqual(mockRun.mock.calls.length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not probe token refresh for az account commands or direct 401 failures", () =>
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

      mockRun.mockImplementationOnce((input) =>
        failAzExit(input, "HTTP 401 Unauthorized\n", "authentication"),
      );
      const unauthorizedError = yield* az
        .execute({ cwd: "/repo", args: ["repos", "pr", "show", "--id", "115"] })
        .pipe(Effect.flip);
      assert.instanceOf(unauthorizedError, AzureDevOpsCli.AzureDevOpsCliAuthenticationError);
      assert.strictEqual(mockRun.mock.calls.length, 2);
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
