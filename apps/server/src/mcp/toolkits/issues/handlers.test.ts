import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type IssueDetail,
  IssueOperationError,
  IssueTrackerKind,
  type ThreadIssueLink,
} from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as AzureDevOpsDriver from "@t3tools/source-control-azure-devops/server/driver";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { Tool } from "effect/ai";
import { FetchHttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as IssueService from "../../../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../../../issue/IssueTrackerRegistry.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import { v2PullRequestThread } from "../../../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as IssueTrackerBindings from "../../../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as IssuesHandlers from "./handlers.ts";
import { IssuesToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const GITHUB = IssueTrackerKind.make("github");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

function makeThread(issues: ReadonlyArray<ThreadIssueLink>) {
  return {
    ...v2PullRequestThread({
      id: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      pullRequests: [],
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-20T00:00:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      latestUserMessageAt: "2026-08-20T00:00:00.000Z",
    }),
    issues,
  };
}

const detail: IssueDetail = {
  tracker: GITHUB,
  host: "github.com",
  scope: "t3tools/t3code",
  key: "7",
  displayKey: "#7",
  title: "Seven",
  url: "https://github.com/T3Tools/T3Code/issues/7",
  author: null,
  state: { category: "open", name: "open" },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: PROJECT_ID,
  projectTitle: "Project",
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  states: [],
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
};

const projectLayer = Layer.mock(ProjectService.ProjectService)({
  getShell: (id) => Effect.succeed(id === PROJECT_ID ? Option.some(project) : Option.none()),
  listShells: () => Effect.succeed([project]),
});

const makeHarness = Effect.fn("makeIssuesToolkitHarness")(function* (
  issues: ReadonlyArray<ThreadIssueLink> = [],
  issueLayer?: Layer.Layer<IssueService.IssueService>,
) {
  const links = yield* Ref.make<ReadonlyArray<ThreadIssueService.LinkThreadIssueInput>>([]);
  const layerDependencies = Layer.mergeAll(
    projectLayer,
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) => Effect.succeed(id === THREAD_ID ? makeThread(issues) : null),
    }),
    issueLayer ??
      Layer.mock(IssueService.IssueService)({
        detail: () => Effect.succeed(detail),
        linkMetadata: () => Effect.succeed(detail),
        projectScope: (projectId) =>
          Effect.succeed({
            projectId,
            tracker: GITHUB,
            host: "github.com",
            scope: "t3tools/t3code",
          }),
        resolveUrl: (url) =>
          Effect.succeed({
            projectId: PROJECT_ID,
            tracker: GITHUB,
            host: "github.com",
            scope: "t3tools/t3code",
            key: url.split("/").at(-1)!,
            writable: true,
          }),
      }),
    Layer.mock(ThreadIssueService.ThreadIssueService)({
      link: (input) =>
        Ref.update(links, (recorded) => [...recorded, input]).pipe(
          Effect.as({ alreadyLinked: false }),
        ),
      unlink: () => Effect.succeed({ wasLinked: true }),
    }),
    McpToolAccessTestkit.liveThreadsLayer,
  );
  const toolkit = yield* IssuesToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof IssuesToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["issues"],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof IssuesToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
      Effect.provide(layerDependencies),
    );
  return { links, call };
});

describe("issue toolkit handlers", () => {
  it.effect("returns a Linear issue by URL with one issue read left before the rate limit", () =>
    Effect.gen(function* () {
      const tracker = IssueTrackerKind.make("linear");
      const host = "linear.app";
      const url = "https://linear.app/acme/issue/ENG-7/seven";
      const readsLeft = yield* Ref.make(1);
      const linear: StandaloneIssueTrackerApi = {
        kind: tracker,
        capabilities: detail.capabilities,
        standalone: {
          tracker,
          displayName: "Linear",
          host,
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
        },
        parseIssueUrl: (link) =>
          link.href === url ? { host, workspace: "acme", scope: "ENG", key: "ENG-7" } : null,
        probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
        getViewer: () => Effect.succeed("user"),
        listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
        getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
        getIssue: ({ key }) =>
          Ref.getAndUpdate(readsLeft, (left) => left - 1).pipe(
            Effect.flatMap((left) =>
              left > 0
                ? Effect.succeed({
                    ...detail,
                    reactions: [],
                    key,
                    url,
                    displayKey: key,
                    body: "Repro steps",
                  })
                : Effect.fail(
                    new IssueTrackerError({
                      tracker,
                      operation: "getIssue",
                      reason: "rate-limited",
                      detail: "Linear's rate limit was reached.",
                    }),
                  ),
            ),
          ),
      };
      const issueLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            projectLayer,
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () => Effect.succeed(new Map([[PROJECT_ID, { tracker, scope: "ENG" }]])),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([linear]),
            ),
          ),
        ),
      );
      const harness = yield* makeHarness([], issueLayer);
      const result = yield* harness.call("read_issue", { url }).pipe(Effect.result);
      expect(result).toMatchObject({
        _tag: "Success",
        success: { url, displayKey: "ENG-7", title: "Seven", body: "Repro steps" },
      });
    }),
  );

  it.effect("runs list_issues and read_issue as interactive reads", () =>
    Effect.gen(function* () {
      const tracker = IssueTrackerKind.make("linear");
      const host = "linear.app";
      const url = "https://linear.app/acme/issue/ENG-7/seven";
      const seen = yield* Ref.make<
        ReadonlyArray<{ readonly op: string; readonly interactive: boolean }>
      >([]);
      const linear: StandaloneIssueTrackerApi = {
        kind: tracker,
        capabilities: detail.capabilities,
        standalone: {
          tracker,
          displayName: "Linear",
          host,
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
        },
        parseIssueUrl: () => null,
        probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
        getViewer: () => Effect.succeed("user"),
        listIssues: () =>
          Effect.gen(function* () {
            const interactive = yield* SourceControlRateLimit.Interactive;
            yield* Ref.update(seen, (entries) => [...entries, { op: "listIssues", interactive }]);
            return { items: [], nextCursor: null };
          }),
        getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
        getIssue: ({ key }) =>
          Effect.gen(function* () {
            const interactive = yield* SourceControlRateLimit.Interactive;
            yield* Ref.update(seen, (entries) => [...entries, { op: "getIssue", interactive }]);
            return {
              ...detail,
              reactions: [],
              key,
              url,
              displayKey: key,
              body: "Interactive detail body",
            };
          }),
      };
      const issueLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            projectLayer,
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () => Effect.succeed(new Map([[PROJECT_ID, { tracker, scope: "ENG" }]])),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([linear]),
            ),
          ),
        ),
      );
      const harness = yield* makeHarness([], issueLayer);
      const listed = yield* harness.call("list_issues", { projectId: PROJECT_ID });
      expect(listed.issues).toEqual([]);
      const read = yield* harness.call("read_issue", { projectId: PROJECT_ID, key: "ENG-7" });
      expect(read).toMatchObject({ key: "ENG-7", body: "Interactive detail body" });
      expect(yield* Ref.get(seen)).toEqual([
        { op: "listIssues", interactive: true },
        { op: "getIssue", interactive: true },
      ]);
    }),
  );

  it.effect("files an issue in the bound Linear team an agent names", () =>
    Effect.gen(function* () {
      const tracker = IssueTrackerKind.make("linear");
      const host = "linear.app";
      const filedIn = yield* Ref.make<ReadonlyArray<string>>([]);
      const linear: StandaloneIssueTrackerApi = {
        kind: tracker,
        capabilities: detail.capabilities,
        standalone: {
          tracker,
          displayName: "Linear",
          host,
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
        },
        parseIssueUrl: () => null,
        probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
        getViewer: () => Effect.succeed("user"),
        listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
        getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
        getIssue: () => Effect.die("unused"),
        create: ({ scope }) =>
          Ref.update(filedIn, (teams) => [...teams, scope]).pipe(
            Effect.as({
              key: `${scope}-1`,
              url: `https://linear.app/acme/issue/${scope}-1`,
              displayKey: `${scope}-1`,
            }),
          ),
      };
      const issueLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            projectLayer,
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () =>
                Effect.succeed(
                  new Map([[PROJECT_ID, { tracker, scope: "ENG", additionalScopes: ["OPS"] }]]),
                ),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([linear]),
            ),
          ),
        ),
      );
      const harness = yield* makeHarness([], issueLayer);

      expect(
        yield* harness.call("create_issue", { title: "Backup ran twice", scope: "ops" }),
      ).toMatchObject({ tracker, scope: "OPS", key: "OPS-1" });
      expect(yield* harness.call("create_issue", { title: "Label typo" })).toMatchObject({
        scope: "ENG",
        key: "ENG-1",
      });
      const unbound = yield* harness
        .call("create_issue", { title: "Flaky test", scope: "QA" })
        .pipe(Effect.flip);
      expect(unbound).toMatchObject({ _tag: "IssueOperationError", reason: "not-found" });
      expect(unbound.message).toContain("Use one of: ENG, OPS.");
      expect(yield* Ref.get(filedIn)).toEqual(["OPS", "ENG"]);
    }),
  );

  it.effect("refuses a credential without the issues capability", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .call("list_thread_issues", {}, ["pull-requests"])
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "McpCapabilityUnavailableError", capability: "issues" });
      // Naming the project or the issue outright must not skip the check.
      const refused = { _tag: "McpCapabilityUnavailableError", capability: "issues" };
      expect(
        yield* harness
          .call("list_issues", { projectId: PROJECT_ID }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
      expect(
        yield* harness
          .call("read_issue", { projectId: PROJECT_ID, key: "7" }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
      expect(
        yield* harness
          .call("read_issue", { projectId: PROJECT_ID, url: detail.url }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
    }),
  );

  it.effect("links by URL with source agent on the token's thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("link_issue", {
        url: "https://github.com/T3Tools/T3Code/issues/7",
      });
      expect(result).toEqual({
        projectId: PROJECT_ID,
        tracker: "github",
        host: "github.com",
        scope: "t3tools/t3code",
        key: "7",
        url: "https://github.com/T3Tools/T3Code/issues/7",
        alreadyLinked: false,
      });
      expect(yield* Ref.get(harness.links)).toEqual([
        {
          threadId: THREAD_ID,
          ref: {
            projectId: PROJECT_ID,
            tracker: "github",
            host: "github.com",
            scope: "t3tools/t3code",
            key: "7",
          },
          url: "https://github.com/T3Tools/T3Code/issues/7",
          displayKey: detail.displayKey,
          title: detail.title,
          source: "agent",
        },
      ]);
    }),
  );

  it.effect("links by key through the thread's project and reads the URL from the tracker", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("link_issue", { key: "7" });
      expect(result.url).toBe(detail.url);
      expect((yield* Ref.get(harness.links))[0]?.url).toBe(detail.url);
      // Named by key and never read: the identity has no URL rather than an empty one, so it can
      // be handed to another issue tool as it is.
      const unlinked = yield* harness.call("unlink_issue", { key: "7" });
      expect(unlinked).toMatchObject({ key: "7", wasLinked: false });
      expect(unlinked).not.toHaveProperty("url");
    }),
  );

  it.effect("lists linked issues from the thread shell as they were named when linked", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([
        {
          tracker: GITHUB,
          host: "github.com",
          scope: "t3tools/t3code",
          key: "7",
          projectId: PROJECT_ID,
          url: detail.url,
          source: "manual",
          linkedAt: "2026-08-10T00:00:00.000Z",
          displayKey: "#7",
          title: "Seven",
        },
      ]);
      const result = yield* harness.call("list_thread_issues", {});
      expect(result.issues).toMatchObject([{ key: "7", title: "Seven", displayKey: "#7" }]);
      const unlinked = yield* harness.call("unlink_issue", { url: detail.url });
      expect(unlinked.wasLinked).toBe(true);
    }),
  );

  it.effect.each([
    ["read_issue", {}],
    ["link_issue", {}],
    ["comment_on_issue", { body: "Done." }],
    ["set_issue_state", { state: "Closed" }],
  ] as const)("says where %s looked for a key it could not find", ([name, rest]) =>
    Effect.gen(function* () {
      const missing = () =>
        Effect.fail(
          new IssueOperationError({
            operation: "detail",
            reason: "not-found",
            detail: "GitHub could not find the requested issue.",
          }),
        );
      const scope = { projectId: PROJECT_ID, tracker: GITHUB, host: "github.com", scope: "a/b" };
      const harness = yield* makeHarness(
        [],
        Layer.mock(IssueService.IssueService)({
          detail: missing,
          linkMetadata: missing,
          comment: missing,
          setState: missing,
          projectScope: () => Effect.succeed(scope),
          resolveUrl: () => Effect.succeed({ ...scope, key: "10626", writable: true }),
        }),
      );
      const call = (target: { readonly key: string } | { readonly url: string }) =>
        harness.call(name, { ...target, ...rest } as never).pipe(Effect.flip);
      const byKey = yield* call({ key: "10626" });
      expect(byKey).toMatchObject({ _tag: "IssueOperationError", reason: "not-found" });
      expect(byKey.message).toContain("GitHub could not find the requested issue.");
      expect(byKey.message).toContain('"10626" in github.com/a/b');
      expect(byKey.message).toContain("pass its web link as url");
      // A link already names its tracker, so the advice would send the agent in a circle.
      const byUrl = yield* call({ url: "https://github.com/a/b/issues/10626" });
      expect(byUrl.message).not.toContain("web link");
    }),
  );
});

const AZURE = IssueTrackerKind.make("azure-devops");
const AZURE_SCOPE = "acme/Web App";
const azureUrl = (key: string) => `https://dev.azure.com/acme/Web%20App/_workitems/edit/${key}`;
const azureRef = (key: string) => ({
  projectId: PROJECT_ID,
  tracker: AZURE,
  host: "dev.azure.com",
  scope: AZURE_SCOPE,
  key,
});
const azureProject: OrchestrationProjectShell = {
  ...project,
  repositoryIdentity: {
    canonicalKey: "dev.azure.com/acme/web app/_git/web",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://dev.azure.com/acme/Web%20App/_git/web",
    },
    provider: SourceControlProviderKind.make("azure-devops"),
    displayName: "acme/Web App/_git/web",
  },
};
/** `az` answers for a work item of another project in the organization too. */
const FOREIGN_KEY = "99";

function azAnswer(args: ReadonlyArray<string>) {
  // On Windows, AzureDevOpsCli invokes Python with `-X utf8 -IBm azure.cli` ahead of the subcommand.
  const cli = args.indexOf("azure.cli");
  const subcommand = cli >= 0 ? args.slice(cli + 1) : args;
  if (subcommand[0] === "boards") {
    const id = subcommand[subcommand.indexOf("--id") + 1]!;
    return {
      id: Number(id),
      url: `https://dev.azure.com/acme/_apis/wit/workItems/${id}`,
      fields: {
        "System.Title": `Work item ${id}`,
        "System.State": "Active",
        "System.CreatedDate": "2026-07-01T00:00:00Z",
        "System.ChangedDate": "2026-07-03T00:00:00Z",
        "System.TeamProject": id === FOREIGN_KEY ? "Other Project" : "web app",
        "System.WorkItemType": "Bug",
      },
    };
  }
  return subcommand.includes("comments") ? { comments: [] } : { value: [] };
}

/** The real tracker, process limits and issue service, over an `az` that holds until `gate` opens. */
const makeAzureHarness = Effect.fn("makeAzureHarness")(function* (
  issues: ReadonlyArray<ThreadIssueLink> = [],
) {
  const gate = yield* Deferred.make<void>();
  const starts = yield* Queue.unbounded<void>();
  const azRuns = yield* Ref.make<ReadonlyArray<string>>([]);
  const process = yield* VcsProcess.make.pipe(
    Effect.provideService(
      ProcessRunner.ProcessRunner,
      ProcessRunner.ProcessRunner.of({
        run: ({ args }) =>
          Effect.gen(function* () {
            yield* Ref.update(azRuns, (runs) => [...runs, args.join(" ")]);
            // Every read of a project shares this one, so holding it would leave a slot free.
            if (!args.includes("workitemtypes")) {
              yield* Queue.offer(starts, undefined);
              yield* Deferred.await(gate);
            }
            return {
              stdout: JSON.stringify(azAnswer(args)),
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      }),
    ),
  );
  const azure = yield* AzureDevOpsDriver.driver.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        TestSourceControlHost.layer({ process: { run: process.run } }),
        SourceControlRateLimit.layer,
        FetchHttpClient.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
  const service = yield* IssueService.IssueService.pipe(
    Effect.provide(
      IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectService.ProjectService)({
              getShell: () => Effect.succeedSome(azureProject),
              listShells: () => Effect.succeed([azureProject]),
            }),
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () => Effect.succeed(new Map()),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([azure.issues!]),
            ),
          ),
        ),
      ),
    ),
  );
  const harness = yield* makeHarness(issues, Layer.succeed(IssueService.IssueService, service));
  /** Fills both `az` slots with detail reads and queues more behind them. */
  const saturate = Effect.gen(function* () {
    const reads = yield* Effect.forEach(
      ["101", "102", "103", "104", "105", "106"],
      (key) => service.detail(azureRef(key)),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    yield* Effect.raceFirst(
      Effect.all([Queue.take(starts), Queue.take(starts)]),
      Fiber.join(reads),
    );
    return reads;
  });
  return { ...harness, gate, azRuns, saturate };
});

describe("linking an Azure DevOps work item", () => {
  it.effect.each([1, 5])(
    "ends %i links queued behind busy az slots with a retryable error",
    (count) =>
      Effect.gen(function* () {
        const harness = yield* makeAzureHarness();
        const background = yield* harness.saturate;
        const keys = Array.from({ length: count }, (_, index) => String(index + 1));
        const links = yield* Effect.forEach(
          keys,
          (key) =>
            harness
              .call("link_issue", { url: azureUrl(key) })
              .pipe(Effect.flip, Effect.timed, Effect.timeoutOption("30 seconds")),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("30 seconds");

        for (const outcome of yield* Fiber.join(links)) {
          const [elapsed, error] = Option.getOrThrowWith(
            outcome,
            () => new Error("link_issue was still waiting for az after 30 seconds"),
          );
          expect(Duration.toMillis(elapsed)).toBeLessThanOrEqual(20_000);
          expect(error).toMatchObject({ _tag: "IssueOperationError", reason: "timed-out" });
        }
        expect(yield* Ref.get(harness.links)).toEqual([]);

        yield* Deferred.succeed(harness.gate, undefined);
        yield* Fiber.join(background);
        const runs = yield* Ref.get(harness.azRuns);
        expect(runs.filter((run) => keys.some((key) => run.includes(`--id ${key} `)))).toEqual([]);

        const retried = yield* harness.call("link_issue", { url: azureUrl("1") });
        expect(retried).toMatchObject({ key: "1", alreadyLinked: false });
        expect(yield* Ref.get(harness.links)).toHaveLength(1);
      }).pipe(Effect.provide(FeatureFlags.layerTest())),
  );

  it.effect("names the work item with one az run", () =>
    Effect.gen(function* () {
      const harness = yield* makeAzureHarness();
      yield* Deferred.succeed(harness.gate, undefined);
      yield* harness.call("link_issue", { url: azureUrl("7") });
      expect(yield* Ref.get(harness.links)).toMatchObject([
        { ref: azureRef("7"), url: azureUrl("7"), title: "Work item 7" },
      ]);
      const runs = yield* Ref.get(harness.azRuns);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toContain("boards work-item show");
      expect(
        azAnswer(["-X", "utf8", "-IBm", "azure.cli", "boards", "work-item", "show", "--id", "7"]),
      ).toMatchObject({ id: 7, fields: { "System.Title": "Work item 7" } });
    }).pipe(Effect.provide(FeatureFlags.layerTest())),
  );

  it.effect("refuses a work item of another project", () =>
    Effect.gen(function* () {
      const harness = yield* makeAzureHarness();
      yield* Deferred.succeed(harness.gate, undefined);
      const error = yield* harness
        .call("link_issue", { url: azureUrl(FOREIGN_KEY) })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "IssueOperationError", reason: "not-found" });
      expect(error.message).toContain('is in the project "Other Project"');
      expect(yield* Ref.get(harness.links)).toEqual([]);
    }).pipe(Effect.provide(FeatureFlags.layerTest())),
  );

  it.effect("answers for an issue that is already linked without az", () =>
    Effect.gen(function* () {
      const harness = yield* makeAzureHarness([
        {
          ...azureRef("7"),
          url: azureUrl("7"),
          source: "manual",
          linkedAt: "2026-08-10T00:00:00.000Z",
          displayKey: "#7",
          title: "Work item 7",
        },
      ]);
      yield* Deferred.succeed(harness.gate, undefined);
      const expected = { ...azureRef("7"), url: azureUrl("7"), alreadyLinked: true };
      expect(yield* harness.call("link_issue", { url: azureUrl("7") })).toEqual(expected);
      expect(yield* harness.call("link_issue", { key: "7" })).toEqual(expected);
      expect(yield* Ref.get(harness.azRuns)).toEqual([]);
    }).pipe(Effect.provide(FeatureFlags.layerTest())),
  );

  it.effect("reuses a detail the server has just read", () =>
    Effect.gen(function* () {
      const harness = yield* makeAzureHarness();
      const background = yield* harness.saturate;
      yield* Deferred.succeed(harness.gate, undefined);
      yield* Fiber.join(background);
      const before = yield* Ref.get(harness.azRuns);
      yield* harness.call("link_issue", { url: azureUrl("101") });
      expect(yield* Ref.get(harness.links)).toMatchObject([{ title: "Work item 101" }]);
      expect(yield* Ref.get(harness.azRuns)).toEqual(before);
    }).pipe(Effect.provide(FeatureFlags.layerTest())),
  );
});
