import * as NodeV8 from "node:v8";

import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerProjectBinding,
} from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  ISSUE_SUMMARY_BATCH_LIMIT,
  IssueTrackerError,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
  type TrackerIssueDetail,
} from "@t3tools/source-control-core/server/IssueTracker";
import { IssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";

import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as IssueService from "./IssueService.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const GITHUB = IssueTrackerKind.make("github");
const LINEAR = IssueTrackerKind.make("linear");

/** A standalone tracker shaped like Linear: its own host, team keys for scopes, `ENG-1` keys. */
function fakeStandaloneTracker(
  overrides: Partial<IssueTrackerApi> = {},
): StandaloneIssueTrackerApi {
  return {
    ...fakeTracker({
      getViewer: () => Effect.succeed("usr_julius"),
      getIssue: (input) =>
        Effect.succeed({
          ...issue(input.key),
          url: `https://linear.app/acme/issue/${input.key}/canonical-title`,
          displayKey: input.key,
          viewer: "usr_julius",
        }),
      ...overrides,
    }),
    kind: LINEAR,
    standalone: {
      tracker: LINEAR,
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: { label: "Personal API key", helpUrl: null },
    },
    parseIssueUrl: (url) => {
      const links = new Map([
        ["https://linear.app/acme/issue/ENG-1/old-title", "acme"],
        ["https://linear.app/acme/issue/ENG-1/issue-title", "acme"],
        ["https://linear.app/acme/issue/ENG-1/canonical-title", "acme"],
        ["https://linear.app/other-workspace/issue/ENG-1/old-title", "other-workspace"],
        ["https://linear.app/other-workspace/issue/ENG-1/canonical-title", "other-workspace"],
      ]);
      const workspace = links.get(url.href);
      return workspace === undefined
        ? null
        : { host: "linear.app", workspace, scope: "ENG", key: "ENG-1" };
    },
    probeCredential: () => Effect.succeed({ account: "julius", scopes: [] }),
  };
}

function project(input: {
  readonly id: string;
  readonly repository?: string;
  readonly provider?: string;
  readonly host?: string;
}): OrchestrationProjectShell {
  const host = input.host ?? "github.com";
  return {
    id: input.id as ProjectId,
    title: input.id,
    workspaceRoot: `/w/${input.id}`,
    ...(input.repository
      ? {
          repositoryIdentity: {
            canonicalKey: normalizeGitRemoteUrl(`https://${host}/${input.repository}.git`),
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: `https://${host}/${input.repository}.git`,
            },
            provider: SourceControlProviderKind.make(input.provider ?? "github"),
            displayName: input.repository,
          },
        }
      : {}),
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
  };
}

function issue(key: string, updatedAt = "2026-07-02T00:00:00Z"): TrackerIssueDetail {
  return {
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/acme/web/issues/${key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    body: "",
    viewer: "julius",
    viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
    states: [],
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
  };
}

function fakeTracker(overrides: Partial<IssueTrackerApi> = {}): IssueTrackerApi {
  return {
    kind: GITHUB,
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
    getViewer: () => Effect.succeed("julius"),
    listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
    getIssue: (input) => Effect.succeed(issue(input.key)),
    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
    comment: () => Effect.void,
    update: () => Effect.void,
    setState: () => Effect.void,
    ...overrides,
  };
}

function makeService(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly trackers: ReadonlyArray<IssueTrackerApi>;
  readonly bindings?: Record<string, IssueTrackerProjectBinding>;
  readonly readBindings?: ReturnType<
    IssueTrackerBindings.IssueTrackerBindingsRepository["Service"]["list"]
  >;
}) {
  // Built in the test's scope: the service stops reading once its layer closes.
  return Layer.build(
    IssueService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
            list: () =>
              input.readBindings ??
              Effect.succeed(
                new Map(
                  Object.entries(input.bindings ?? {}).map(([id, binding]) => [
                    id as ProjectId,
                    binding,
                  ]),
                ),
              ),
          }),
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers(input.trackers),
          ),
          Layer.mock(ProjectService.ProjectService)({
            listShells: () => Effect.succeed(input.projects),
            getShell: (projectId) =>
              Effect.succeed(Option.fromNullishOr(input.projects.find((p) => p.id === projectId))),
          }),
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: () => Effect.succeed(null),
          }),
        ),
      ),
    ),
  ).pipe(Effect.map(Context.get(IssueService.IssueService)));
}

describe("IssueService", () => {
  it.effect("places a project where its host keeps its issues", () =>
    Effect.gen(function* () {
      const azure = IssueTrackerKind.make("azure-devops");
      const service = yield* makeService({
        projects: [
          project({
            id: "p",
            provider: "azure-devops",
            host: "dev.azure.com",
            repository: "acme/Web App/_git/web",
          }),
        ],
        trackers: [fakeTracker({ kind: azure })],
      });
      expect(yield* service.projectScope("p" as ProjectId)).toEqual({
        projectId: "p",
        tracker: "azure-devops",
        host: "dev.azure.com",
        scope: "acme/Web App",
      });
    }),
  );

  it.effect("reads another repository on the same host but refuses to write to it", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            comment: (input) =>
              Effect.sync(() => {
                writes.push(`${input.scope}#${input.key}`);
              }),
          }),
        ],
      });
      const own = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "1" };
      const external = { ...own, scope: "other/backend", key: "7" };

      expect((yield* service.detail(own)).writable).toBe(true);
      // The external issue is served by the project's checkout and credentials, read-only.
      const detail = yield* service.detail(external);
      expect(detail).toMatchObject({ writable: false, scope: "other/backend", key: "7" });

      yield* service.comment({ ...own, body: "ok" });
      const refused = yield* service.comment({ ...external, body: "no" }).pipe(Effect.result);
      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "IssueOperationError", reason: "read-only" },
      });
      expect(writes).toEqual(["acme/web#1"]);

      // A link's port picks the server: the project bound with it, not a default-port namesake.
      const ported = yield* makeService({
        projects: [
          project({ id: "plain", repository: "acme/web", provider: "forgejo", host: "gitea.test" }),
          project({
            id: "ported",
            repository: "acme/web",
            provider: "forgejo",
            host: "gitea.test:8443",
          }),
        ],
        trackers: [fakeTracker({ kind: IssueTrackerKind.make("forgejo") })],
      });
      expect(yield* ported.resolveUrl("https://gitea.test:8443/acme/web/issues/3")).toMatchObject({
        projectId: "ported",
        host: "gitea.test:8443",
        key: "3",
        writable: true,
      });
      expect(yield* ported.resolveUrl("https://gitea.test/acme/web/issues/3")).toMatchObject({
        projectId: "plain",
        host: "gitea.test",
      });

      // A GitHub Enterprise Server's hostname need not say "github"; its project vouches for it.
      const enterprise = yield* makeService({
        projects: [project({ id: "ghes", repository: "acme/web", host: "code.acme.test" })],
        trackers: [fakeTracker()],
      });
      expect(
        yield* enterprise.resolveUrl("https://code.acme.test/acme/web/issues/7"),
      ).toMatchObject({ projectId: "ghes", host: "code.acme.test", key: "7", writable: true });

      // The same holds for a self-hosted Forgejo.
      const forgejo = yield* makeService({
        projects: [
          project({
            id: "forge",
            repository: "acme/web",
            provider: "forgejo",
            host: "code.acme.test",
          }),
        ],
        trackers: [fakeTracker({ kind: IssueTrackerKind.make("forgejo") })],
      });
      expect(yield* forgejo.resolveUrl("https://code.acme.test/acme/web/issues/7")).toMatchObject({
        projectId: "forge",
        host: "code.acme.test",
        key: "7",
      });

      // A fork lists its upstream's issues and its own, counted once, and may write to both.
      const fork = project({ id: "fork", repository: "acme/web" });
      const forked = yield* makeService({
        projects: [
          {
            ...fork,
            repositoryIdentity: {
              ...fork.repositoryIdentity!,
              origin: { canonicalKey: "github.com/me/web" },
            },
          },
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) =>
              Effect.succeed({ items: [issue(input.scope)], nextCursor: null }),
            comment: (input) =>
              Effect.sync(() => {
                writes.push(`${input.scope}#${input.key}`);
              }),
          }),
        ],
      });
      const listed = yield* forked.list({ state: "open" });
      expect(listed.entries.map((entry) => entry.scope).sort()).toEqual(["acme/web", "me/web"]);
      expect(listed.trackers).toEqual([expect.objectContaining({ projectCount: 1 })]);
      yield* forked.comment({
        ...own,
        projectId: "fork" as ProjectId,
        scope: "me/web",
        body: "ok",
      });
      expect(writes).toEqual(["acme/web#1", "me/web#1"]);

      // Another host is not reachable through this project's credentials at all.
      const elsewhere = yield* Effect.flip(service.detail({ ...own, host: "ghe.example.test" }));
      expect(elsewhere).toMatchObject({
        _tag: "IssueUnavailableError",
        reason: "tracker-unsupported",
      });
    }),
  );

  it.effect(
    "does not call a GitHub issue URL unbrowsable when no project is a GitHub checkout",
    () =>
      Effect.gen(function* () {
        // A plain folder project, while GitHub itself is a supported tracker.
        const service = yield* makeService({
          projects: [project({ id: "folder" })],
          trackers: [fakeTracker()],
        });
        const resolved = yield* service
          .resolveUrl("https://github.com/acme/web/issues/1", "folder" as ProjectId)
          .pipe(Effect.result);
        if (resolved._tag === "Failure") {
          expect(resolved.failure).not.toMatchObject({
            _tag: "IssueUnavailableError",
            reason: "tracker-unsupported",
          });
        }
      }),
  );

  it.effect("resolves both legacy Azure work item URLs through the bound project", () =>
    Effect.gen(function* () {
      const tracker = IssueTrackerKind.make("azure-devops");
      const host = "acme.visualstudio.com";
      const service = yield* makeService({
        projects: [
          project({ id: "api", repository: "Api/_git/api", provider: tracker, host }),
          project({
            id: "web",
            repository: "DefaultCollection/Web/_git/web",
            provider: tracker,
            host,
          }),
        ],
        trackers: [fakeTracker({ kind: tracker })],
      });
      for (const path of ["Web", "DefaultCollection/Web"]) {
        const ref = yield* service.resolveUrl(
          `https://${host}/${path}/_workitems/edit/9`,
          "api" as ProjectId,
        );
        expect(ref).toEqual({
          projectId: "web",
          tracker,
          host,
          scope: "DefaultCollection/Web",
          key: "9",
          writable: true,
        });
      }
    }),
  );

  it.effect("sends writes as interactive requests and reads as background ones", () =>
    Effect.gen(function* () {
      const interactive: Array<readonly [string, boolean]> = [];
      const record = (operation: string) =>
        Effect.gen(function* () {
          interactive.push([operation, yield* SourceControlRateLimit.Interactive]);
        });
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            getComments: () =>
              record("comments").pipe(Effect.as({ comments: [], nextCursor: null })),
            comment: () => record("comment"),
          }),
        ],
      });
      const ref = {
        projectId: "web" as ProjectId,
        tracker: GITHUB,
        scope: "acme/web",
        key: "42",
      };
      yield* service.comments({ ...ref, cursor: "next" });
      yield* service.comment({ ...ref, body: "Repro attached." });
      expect(interactive).toEqual([
        ["comments", false],
        ["comment", true],
      ]);
    }),
  );

  it.effect("shares one tracker read of an issue until a write or an explicit refresh", () =>
    Effect.gen(function* () {
      let reads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "acme/web" }),
          project({ id: "worktree", repository: "acme/web" }),
        ],
        trackers: [
          fakeTracker({
            getIssue: (input) => Effect.sync(() => (reads++, issue(input.key))),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "42" };
      // Every client and project polling one issue costs the tracker one read.
      yield* Effect.all(
        [
          service.detail(ref),
          service.detail(ref),
          service.detail({ ...ref, projectId: "worktree" as ProjectId }),
        ],
        { concurrency: "unbounded" },
      );
      expect((yield* service.detail(ref)).projectId).toBe("web");
      expect(reads).toBe(1);
      yield* service.detail({ ...ref, key: "43" });
      expect(reads).toBe(2);

      yield* service.comment({ ...ref, body: "Repro attached." });
      yield* service.detail(ref);
      expect(reads).toBe(3);

      // An explicit refresh sees what changed on the tracker itself.
      yield* service.detail({ ...ref, refresh: true });
      yield* service.detail(ref);
      expect(reads).toBe(4);
    }),
  );

  it.effect("reads the linked issues asked for together in one background read", () =>
    Effect.gen(function* () {
      const reads: Array<readonly [ReadonlyArray<string>, boolean]> = [];
      let details = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "acme/web" }),
          project({ id: "worktree", repository: "acme/web" }),
          project({ id: "docs", repository: "acme/docs" }),
        ],
        trackers: [
          fakeTracker({
            getIssue: (input) => Effect.sync(() => (details++, issue(input.key))),
            getIssueSummaries: (input) =>
              Effect.gen(function* () {
                reads.push([
                  input.keys.map((key) => `${input.scope}#${key}`),
                  yield* VcsProcess.Background,
                ]);
                // A tracker answers in an order of its own, without what it does not have.
                return input.keys.flatMap((key) => (key === "404" ? [] : [issue(key)])).reverse();
              }),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web" };
      // One more than a tracker is asked for at a time once the missing one joins them.
      const keys = Array.from({ length: ISSUE_SUMMARY_BATCH_LIMIT }, (_, index) =>
        String(index + 1),
      );
      const shown = yield* Effect.all(
        {
          rows: Effect.forEach(keys, (key) => service.summary({ ...ref, key }), {
            concurrency: "unbounded",
          }),
          // The same issue in another chat, whose project is another checkout of the repository.
          again: service.summary({ ...ref, projectId: "worktree" as ProjectId, key: "7" }),
          missing: Effect.flip(service.summary({ ...ref, key: "404" })),
          docs: service.summary({
            ...ref,
            projectId: "docs" as ProjectId,
            scope: "acme/docs",
            key: "7",
          }),
        },
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      const { rows, again, missing, docs } = yield* Fiber.join(shown);

      expect(rows.map((row) => row.title)).toEqual(keys.map((key) => `Issue ${key}`));
      expect(rows[6]).toMatchObject({ tracker: "github", host: "github.com", scope: "acme/web" });
      expect(again.key).toBe("7");
      expect(docs.scope).toBe("acme/docs");
      expect(missing).toMatchObject({ _tag: "IssueOperationError", reason: "not-found" });
      expect(reads).toEqual([
        [keys.map((key) => `acme/web#${key}`), true],
        [["acme/web#404"], true],
        [["acme/docs#7"], true],
      ]);
      expect(details).toBe(0);

      yield* service.summary({ ...ref, key: "7" });
      expect(reads).toHaveLength(3);
    }),
  );

  it.effect.each(["answers", "fails", "answers a caller that left"] as const)(
    "reads the linked issues asked for during a read together once it %s",
    (outcome) =>
      Effect.gen(function* () {
        const reads: string[][] = [];
        const held = yield* Deferred.make<void, IssueTrackerError>();
        const service = yield* makeService({
          projects: [
            project({ id: "web", repository: "acme/web" }),
            project({ id: "docs", repository: "acme/docs" }),
          ],
          trackers: [
            fakeTracker({
              getIssueSummaries: (input) =>
                Effect.gen(function* () {
                  reads.push(input.keys.map((key) => `${input.scope}#${key}`));
                  if (reads.length === 1) yield* Deferred.await(held);
                  return input.keys.map((key) => issue(key));
                }),
            }),
          ],
        });
        // Long enough for a read of its own to start, had it not waited for the one under way.
        const ask = (id: string, keys: ReadonlyArray<string>) =>
          Effect.forEach(
            keys,
            (key) =>
              service.summary({
                projectId: id as ProjectId,
                tracker: GITHUB,
                scope: `acme/${id}`,
                key,
              }),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.forkChild({ startImmediately: true }),
            Effect.tap(() => TestClock.adjust("1 second")),
          );

        const first = yield* ask("web", ["1"]);
        if (outcome === "answers a caller that left") yield* Fiber.interrupt(first);
        const second = yield* ask("web", ["2"]);
        // Fills the waiting read and leaves one issue for the read after it.
        const rest = Array.from({ length: ISSUE_SUMMARY_BATCH_LIMIT }, (_, index) =>
          String(index + 3),
        );
        const burst = yield* ask("web", rest);
        const docs = yield* ask("docs", ["7"]);

        // Another repository does not wait for this one.
        expect((yield* Fiber.join(docs)).map((row) => row.title)).toEqual(["Issue 7"]);
        expect(reads).toEqual([["acme/web#1"], ["acme/docs#7"]]);

        yield* outcome === "fails"
          ? Deferred.fail(
              held,
              new IssueTrackerError({
                tracker: GITHUB,
                operation: "getIssueSummaries",
                reason: "timed-out",
                detail: "GitHub did not answer in time.",
              }),
            )
          : Deferred.succeed(held, undefined);
        yield* TestClock.adjust("1 second");
        expect((yield* Fiber.await(first))._tag).toBe(
          outcome === "answers" ? "Success" : "Failure",
        );
        expect((yield* Fiber.join(second)).map((row) => row.title)).toEqual(["Issue 2"]);
        expect((yield* Fiber.join(burst)).map((row) => row.title)).toEqual(
          rest.map((key) => `Issue ${key}`),
        );
        expect(reads.slice(2)).toEqual([
          ["2", ...rest.slice(0, -1)].map((key) => `acme/web#${key}`),
          [`acme/web#${rest.at(-1)}`],
        ]);
      }),
  );

  it.effect("keeps nothing for a repository once its linked issues are read", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            getIssueSummaries: (input) => Effect.succeed(input.keys.map((key) => issue(key))),
          }),
        ],
      });
      // A client can name any repository on the host, so a store of one entry each never stops growing.
      const readRepositories = (from: number) =>
        Effect.forEach(
          Array.from({ length: 25 }, (_, index) => `other/repository-${from + index}`),
          (scope) =>
            service.summary({ projectId: "web" as ProjectId, tracker: GITHUB, scope, key: "1" }),
          { concurrency: "unbounded" },
        ).pipe(
          Effect.forkChild({ startImmediately: true }),
          Effect.tap(() => TestClock.adjust("1 second")),
          Effect.flatMap(Fiber.join),
        );
      // Counts after a full GC. The class is not exported; every semaphore is made by it.
      const semaphores = () =>
        NodeV8.queryObjects(Semaphore.makeUnsafe(1).constructor as new () => unknown, {
          format: "count",
        });
      yield* readRepositories(0);
      const before = semaphores();
      yield* readRepositories(25);
      // Every semaphore of the process counts, so others that end meanwhile make it fewer.
      expect(semaphores()).toBeLessThanOrEqual(before);
    }),
  );

  it.effect("shows a linked issue as the last full read or write left it", () =>
    Effect.gen(function* () {
      let title = "Before";
      const reads: string[] = [];
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            getIssue: (input) =>
              Effect.sync(() => (reads.push("detail"), { ...issue(input.key), title })),
            getIssueSummaries: (input) =>
              Effect.sync(
                () => (reads.push("summary"), input.keys.map((key) => ({ ...issue(key), title }))),
              ),
            setState: () => Effect.sync(() => void (title = "After the write")),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "42" };
      const row = Effect.gen(function* () {
        const summary = yield* service
          .summary(ref)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("1 second");
        return (yield* Fiber.join(summary)).title;
      });
      expect(yield* row).toBe("Before");

      yield* service.setState({ ...ref, state: "closed" });
      expect(yield* row).toBe("After the write");
      expect(reads).toEqual(["summary", "summary"]);

      // The issue opened beside its row is read once for both, refreshed ones included.
      title = "After a refresh";
      yield* service.detail({ ...ref, refresh: true });
      expect(yield* row).toBe("After a refresh");
      expect(reads).toEqual(["summary", "summary", "detail"]);

      // Neither copy outlives the other: the row never goes back to what it showed before.
      yield* TestClock.adjust("30 seconds");
      title = "Later";
      expect(yield* row).toBe("Later");
      expect(reads).toEqual(["summary", "summary", "detail", "summary"]);
    }),
  );

  it.effect("fails a linked issue's row on its own and asks again next time", () =>
    Effect.gen(function* () {
      let reads = 0;
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            getIssueSummaries: (input) =>
              reads++ === 0
                ? Effect.fail(
                    new IssueTrackerError({
                      tracker: GITHUB,
                      operation: "getIssueSummaries",
                      reason: "timed-out",
                      detail: "GitHub did not answer in time.",
                    }),
                  )
                : Effect.succeed(input.keys.map((key) => issue(key))),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "42" };
      const failed = yield* service
        .summary(ref)
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(failed)).toMatchObject({
        operation: "summary",
        reason: "timed-out",
      });
      const row = yield* service.summary(ref).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(row)).title).toBe("Issue 42");
    }),
  );

  it.effect("reads a linked issue in full, once, where the tracker has no shared read", () =>
    Effect.gen(function* () {
      let reads = 0;
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({ getIssue: (input) => Effect.sync(() => (reads++, issue(input.key))) }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "42" };
      const [row] = yield* Effect.all([service.summary(ref), service.detail(ref)], {
        concurrency: "unbounded",
      });
      expect(row).toMatchObject({ title: "Issue 42", tracker: "github", scope: "acme/web" });
      expect(reads).toBe(1);
    }),
  );

  it.effect("ends a link lookup the tracker never answers, past a detail read still pending", () =>
    Effect.gen(function* () {
      const lookups: boolean[] = [];
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            getIssue: () => Effect.never,
            getIssueLink: () =>
              Effect.gen(function* () {
                lookups.push(yield* SourceControlRateLimit.Interactive);
                return yield* Effect.never;
              }),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "42" };
      yield* service.detail(ref).pipe(Effect.forkChild({ startImmediately: true }));
      const link = yield* service
        .linkMetadata(ref)
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("20 seconds");
      expect(yield* Fiber.join(link)).toMatchObject({
        _tag: "IssueOperationError",
        reason: "timed-out",
      });
      expect(lookups).toEqual([true]);
    }),
  );

  it.effect("refuses what the tracker did not declare before calling it", () =>
    Effect.gen(function* () {
      let calls = 0;
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            setState: () =>
              Effect.sync(() => {
                calls += 1;
              }),
            setReaction: () =>
              Effect.sync(() => {
                calls += 1;
              }),
          }),
        ],
      });
      const ref = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "1" };

      // The state is the tracker's own name, passed through: the tracker is what proves it.
      yield* service.setState({ ...ref, state: "In Review" });
      const reaction = yield* Effect.flip(
        service.react({ ...ref, content: "heart", reacted: true }),
      );
      expect(reaction._tag).toBe("IssueOperationError");
      expect(calls).toBe(1);
    }),
  );

  it.effect("deduplicates and pages repositories despite partial failures", () =>
    Effect.gen(function* () {
      const listed: string[] = [];
      let failContinuation = true;
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "Acme/Web" }),
          project({ id: "web-worktree", repository: "acme/web" }),
          project({ id: "api", repository: "acme/api" }),
          project({ id: "docs", repository: "acme/docs" }),
          project({
            id: "gitlab",
            repository: "acme/gl",
            provider: "gitlab",
            host: "gitlab.com",
          }),
          project({ id: "plain" }),
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) =>
              Effect.gen(function* () {
                listed.push(input.scope);
                if (input.scope === "acme/api")
                  return yield* new IssueTrackerError({
                    tracker: GITHUB,
                    operation: "listIssues",
                    reason: "failed",
                    // A tracker may fail without a detail; the wire error still needs one.
                    detail: " ",
                  });
                if (input.scope === "acme/docs")
                  return { items: [issue("3", "2026-07-04T00:00:00Z")], nextCursor: null };
                if (input.cursor === "next" && failContinuation) {
                  failContinuation = false;
                  return yield* new IssueTrackerError({
                    tracker: GITHUB,
                    operation: "listIssues",
                    reason: "failed",
                    detail: "try again",
                  });
                }
                if (input.cursor === "next")
                  return { items: [issue("4", "2026-07-01T00:00:00Z")], nextCursor: null };
                return {
                  items: [issue("1"), issue("2", "2026-07-05T00:00:00Z")],
                  nextCursor: "next",
                };
              }),
          }),
        ],
      });
      const result = yield* service.list({ state: "open" });
      expect(listed.sort()).toEqual(["Acme/Web", "acme/api", "acme/docs"]);
      expect(result.entries.map((entry) => [entry.projectId, entry.key])).toEqual([
        ["web", "2"],
        ["docs", "3"],
        ["web", "1"],
      ]);
      expect(
        result.entries.filter((entry) => entry.projectId === "web").map((entry) => entry.scope),
      ).toEqual(["Acme/Web", "Acme/Web"]);
      expect(result.nextCursors).toEqual({ "github.com acme/web": "next" });
      expect(result.errors).toEqual([
        { projectId: "api", projectTitle: "api", message: "The issue tracker request failed." },
      ]);
      expect(result.viewers).toEqual({});
      expect(result.trackers).toEqual([
        expect.objectContaining({ host: "github.com", projectCount: 4, configured: true }),
        expect.objectContaining({
          host: "gitlab.com",
          tracker: "gitlab",
          projectCount: 1,
          configured: false,
          capabilities: null,
        }),
      ]);

      // Narrowing to one host still names every tracker, so the client can switch between them.
      // Narrowing by involvement reads the account it compares against.
      const narrowed = yield* service.list({
        state: "open",
        host: "github.com",
        involvement: "assigned",
      });
      expect(narrowed.viewers).toEqual({ "github.com": "julius" });
      expect(narrowed.entries.every((entry) => entry.host === "github.com")).toBe(true);
      expect(narrowed.trackers.map((tracker) => tracker.host)).toEqual([
        "github.com",
        "gitlab.com",
      ]);

      // A continuation only reads the scopes it names.
      listed.length = 0;
      const failed = yield* service.list({
        state: "open",
        cursors: result.nextCursors,
      });
      expect(listed).toEqual(["Acme/Web"]);
      expect(failed.nextCursors).toEqual(result.nextCursors);
      expect(failed.errors).toEqual([
        { projectId: "web", projectTitle: "web", message: "try again" },
      ]);
      const next = yield* service.list({ state: "open", cursors: failed.nextCursors });
      expect(next.entries.map((entry) => [entry.projectId, entry.key])).toEqual([["web", "4"]]);
      expect(next.nextCursors).toEqual({});
      expect(next.errors).toEqual([]);

      // The cursor belongs to the scope, not to the project whose spelling first read it.
      listed.length = 0;
      const through = yield* service.list({
        state: "open",
        projectId: "web-worktree" as ProjectId,
        cursors: result.nextCursors,
      });
      expect(listed).toEqual(["acme/web"]);
      expect(through.entries.map((entry) => entry.key)).toEqual(["4"]);
    }),
  );
});

describe("IssueService with a standalone tracker", () => {
  it.effect("reads bindings once per listing and sees changes on the next listing", () =>
    Effect.gen(function* () {
      const web = project({ id: "web", repository: "acme/web" });
      const docs = project({ id: "docs", repository: "acme/docs" });
      let reads = 0;
      let scope = "ENG";
      const service = yield* makeService({
        projects: [web, docs],
        trackers: [fakeTracker(), fakeStandaloneTracker()],
        readBindings: Effect.sync(() => {
          reads += 1;
          return new Map([[web.id, { tracker: LINEAR, scope }]]);
        }),
      });

      const first = yield* service.list({ state: "open" });
      expect(first.scopes?.map((entry) => entry.scope)).toEqual(["ENG", "acme/web", "acme/docs"]);
      expect(reads).toBe(1);

      scope = "OPS";
      const next = yield* service.list({ state: "open", refresh: true });
      expect(next.scopes?.map((entry) => entry.scope)).toEqual(["OPS", "acme/web", "acme/docs"]);
      expect(reads).toBe(2);

      const missing = yield* service.list({ state: "open", projectId: "missing" as ProjectId });
      expect(missing.scopes).toEqual([]);
      expect(reads).toBe(2);
    }),
  );

  it.effect("reads each project's team as the account it is bound with", () =>
    Effect.gen(function* () {
      const asWhom = Effect.map(IssueTrackerAccount, (account) => account ?? "first");
      const fail = (reason: IssueTrackerError["reason"], retryAt?: number) =>
        new IssueTrackerError({
          tracker: LINEAR,
          operation: "read",
          reason,
          detail: reason,
          ...(retryAt === undefined ? {} : { retryAt }),
        });
      const twoAccounts = (overrides: Partial<IssueTrackerApi>) =>
        makeService({
          projects: [project({ id: "work" }), project({ id: "home" })],
          trackers: [fakeStandaloneTracker(overrides)],
          bindings: {
            work: { tracker: LINEAR, scope: "ENG" },
            home: {
              tracker: LINEAR,
              accountId: IssueTrackerAccountId.make("second"),
              scope: "ENG",
            },
          },
        });
      const calls: string[] = [];
      const service = yield* twoAccounts({
        getViewer: () => Effect.map(asWhom, (account) => `viewer-${account}`),
        listIssues: (input) =>
          Effect.map(asWhom, (account) => {
            calls.push(`${account} ${input.cursor ?? ""}`);
            return { items: [issue("ENG-1")], nextCursor: `${account}-next` };
          }),
        getIssue: (input) =>
          Effect.map(asWhom, (account) => ({
            ...issue(input.key),
            title: account,
            url: `https://linear.app/${account === "first" ? "acme" : "other-workspace"}/issue/${input.key}/canonical-title`,
          })),
      });

      // The same team key on two accounts is two scopes, each with its own cursor and viewer.
      const listed = yield* service.list({ state: "open", involvement: "assigned" });
      expect(calls.sort()).toEqual(["first ", "second "]);
      expect(listed).toMatchObject({
        viewers: { "linear.app": "viewer-first", "linear.app second": "viewer-second" },
        nextCursors: { "linear.app eng": "first-next", "linear.app second/eng": "second-next" },
      });
      calls.length = 0;
      yield* service.list({ state: "open", cursors: { "linear.app second/eng": "second-next" } });
      expect(calls).toEqual(["second second-next"]);
      const ref = { tracker: LINEAR, scope: "ENG", key: "ENG-1", projectId: "home" as ProjectId };
      expect(yield* service.detail(ref)).toMatchObject({ title: "second" });

      // A link resolves through the account whose workspace it names, whichever is preferred.
      expect(
        yield* service.resolveUrl(
          "https://linear.app/other-workspace/issue/ENG-1/old-title",
          "work" as ProjectId,
        ),
      ).toMatchObject({ projectId: "home", issue: { title: "second" } });

      // One refused key leaves the group usable, even on a continuation that skips the other.
      const refusing = (refused: ReadonlyArray<string>) =>
        twoAccounts({
          listIssues: () =>
            Effect.flatMap(asWhom, (account) =>
              refused.includes(account)
                ? Effect.fail(fail("unauthenticated"))
                : Effect.succeed({ items: [], nextCursor: null }),
            ),
        });
      const partly = yield* (yield* refusing(["second"])).list({ state: "open" });
      expect(partly).toMatchObject({
        trackers: [{ configured: true }],
        errors: [{ projectId: "home" }],
      });
      const continued = yield* (yield* refusing(["second"])).list({
        state: "open",
        cursors: { "linear.app second/eng": "second-next" },
      });
      expect(continued.trackers).toMatchObject([{ configured: true }]);
      const none = yield* (yield* refusing(["first", "second"])).list({ state: "open" });
      expect(none.trackers).toMatchObject([{ configured: false }]);

      // The preferred account missing the key does not hide why the link's own account failed.
      const limited = yield* twoAccounts({
        getIssue: () =>
          Effect.flatMap(asWhom, (account) =>
            Effect.fail(account === "first" ? fail("not-found") : fail("rate-limited", 60)),
          ),
      });
      expect(
        yield* Effect.flip(
          limited.resolveUrl(
            "https://linear.app/other-workspace/issue/ENG-1/old-title",
            "work" as ProjectId,
          ),
        ),
      ).toMatchObject({ reason: "rate-limited", retryAt: 60 });

      // Two users of one workspace: the account bound to the link's exact team serves it.
      const sameWorkspace = yield* makeService({
        projects: [project({ id: "ops" }), project({ id: "eng" })],
        trackers: [fakeStandaloneTracker()],
        bindings: {
          ops: { tracker: LINEAR, scope: "OPS" },
          eng: { tracker: LINEAR, accountId: IssueTrackerAccountId.make("second"), scope: "ENG" },
        },
      });
      expect(
        yield* sameWorkspace.resolveUrl(
          "https://linear.app/acme/issue/ENG-1/old-title",
          "ops" as ProjectId,
        ),
      ).toMatchObject({ projectId: "eng", writable: true });
    }),
  );

  it.effect("rejects a URL from another workspace with the same team and issue key", () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [project({ id: "web" })],
        trackers: [fakeStandaloneTracker()],
        bindings: { web: { tracker: LINEAR, scope: "ENG" } },
      });
      expect(
        yield* service.resolveUrl("https://linear.app/acme/issue/ENG-1/old-title"),
      ).toMatchObject({ key: "ENG-1", writable: true });
      const refused = yield* service
        .resolveUrl("https://linear.app/other-workspace/issue/ENG-1/old-title")
        .pipe(Effect.result);
      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "IssueOperationError",
          operation: "resolveUrl",
          reason: "not-found",
          detail: "This issue URL does not belong to the connected workspace.",
        },
      });
    }),
  );

  it.effect("lists a bound project's standalone scopes beside its git host and serves them", () =>
    Effect.gen(function* () {
      const listed: string[] = [];
      const record = (tracker: IssueTrackerKind): Partial<IssueTrackerApi> => ({
        listIssues: (input) =>
          Effect.sync(() => {
            listed.push(`${tracker} ${input.host} ${input.scope}`);
            return {
              items: [issue(tracker === LINEAR ? `${input.scope}-1` : "1")],
              nextCursor: null,
            };
          }),
      });
      const projects = [project({ id: "web", repository: "acme/web" }), project({ id: "notes" })];
      const trackers = [fakeTracker(record(GITHUB)), fakeStandaloneTracker(record(LINEAR))];
      const bound = yield* makeService({
        projects: [...projects, project({ id: "api", repository: "acme/api" })],
        trackers,
        bindings: {
          ["web" as ProjectId]: { tracker: LINEAR, scope: "ENG", additionalScopes: ["OPS"] },
        },
      });

      const result = yield* bound.list({ state: "open" });
      expect(listed.sort()).toEqual([
        "github github.com acme/api",
        "github github.com acme/web",
        "linear linear.app ENG",
        "linear linear.app OPS",
      ]);
      expect(result.entries.map((entry) => [entry.tracker, entry.scope, entry.key]).sort()).toEqual(
        [
          ["github", "acme/api", "1"],
          ["github", "acme/web", "1"],
          ["linear", "ENG", "ENG-1"],
          ["linear", "OPS", "OPS-1"],
        ],
      );
      expect(
        result.trackers
          .map((tracker) => [tracker.tracker, tracker.host, tracker.projectCount])
          .sort(),
      ).toEqual([
        ["github", "github.com", 2],
        ["linear", "linear.app", 1],
      ]);
      expect(result.scopes).toContainEqual({
        projectId: "web",
        tracker: "linear",
        host: "linear.app",
        scope: "ENG",
      });
      // Narrowed to one project, both of its trackers are still read.
      listed.length = 0;
      const selected = yield* bound.list({ state: "open", projectId: "web" as ProjectId });
      expect(listed.sort()).toEqual([
        "github github.com acme/web",
        "linear linear.app ENG",
        "linear linear.app OPS",
      ]);
      expect(selected.entries.map((entry) => [entry.projectId, entry.scope]).sort()).toEqual([
        ["web", "ENG"],
        ["web", "OPS"],
        ["web", "acme/web"],
      ]);
      listed.length = 0;
      yield* bound.list({ state: "open", excludeProjectIds: ["web" as ProjectId] });
      expect(listed).toEqual(["github github.com acme/api"]);
      // A reference picks the project's tracker by kind; both are the project's own, so writable.
      const linearRef = {
        projectId: "web" as ProjectId,
        tracker: LINEAR,
        scope: "ENG",
        key: "ENG-1",
      };
      expect(yield* bound.detail(linearRef)).toMatchObject({ host: "linear.app", writable: true });
      expect(yield* bound.detail({ ...linearRef, scope: "OPS", key: "OPS-1" })).toMatchObject({
        writable: true,
      });
      expect(yield* bound.detail({ ...linearRef, scope: "QA", key: "QA-1" })).toMatchObject({
        writable: false,
      });
      expect((yield* bound.projectScope("web" as ProjectId)).scope).toBe("ENG");
      expect((yield* bound.projectScope("web" as ProjectId, { key: "ops-12" })).scope).toBe("OPS");
      expect(yield* bound.projectScope("web" as ProjectId, { scope: "ACME/Web" })).toMatchObject({
        tracker: GITHUB,
        host: "github.com",
        scope: "acme/web",
      });
      expect(
        yield* bound.detail({
          projectId: "web" as ProjectId,
          tracker: GITHUB,
          scope: "acme/web",
          key: "1",
        }),
      ).toMatchObject({ host: "github.com", writable: true });

      const resolved = yield* bound
        .resolveUrl("https://linear.app/acme/issue/ENG-1/issue-title", "web" as ProjectId)
        .pipe(Effect.result);
      expect(resolved).toMatchObject({
        _tag: "Success",
        success: {
          projectId: "web",
          tracker: LINEAR,
          host: "linear.app",
          scope: "ENG",
          key: "ENG-1",
          writable: true,
        },
      });

      // Unbound, the standalone scope is gone and its references are unsupported.
      listed.length = 0;
      const unbound = yield* makeService({ projects, trackers });
      const after = yield* unbound.list({ state: "open" });
      expect(listed).toEqual(["github github.com acme/web"]);
      expect(after.trackers.map((tracker) => tracker.tracker)).toEqual(["github"]);
      const refused = yield* Effect.flip(unbound.detail(linearRef));
      expect(refused).toMatchObject({
        _tag: "IssueUnavailableError",
        reason: "tracker-unsupported",
      });

      // A project with no remote at all can still be bound, and then has only the standalone one.
      const standaloneOnly = yield* makeService({
        projects,
        trackers,
        bindings: { ["notes" as ProjectId]: { tracker: LINEAR, scope: "OPS" } },
      });
      const notes = yield* standaloneOnly.list({ state: "open", projectId: "notes" as ProjectId });
      expect(notes.entries.map((entry) => [entry.projectId, entry.scope])).toEqual([
        ["notes", "OPS"],
      ]);

      // Bindings that cannot be read fail the listing; they are not taken for "none bound".
      const unreadable = yield* makeService({
        projects,
        trackers,
        readBindings: Effect.fail(
          new PersistenceSqlError({
            operation: "IssueTrackerBindingsRepository.list",
            detail: "disk I/O error",
          }),
        ),
      });
      expect(yield* Effect.flip(unreadable.list({ state: "open" }))).toMatchObject({
        _tag: "IssueOperationError",
        operation: "listProjects",
      });
    }),
  );

  it.effect("orders merged entries by createdAt when sort is created and updatedAt otherwise", () =>
    Effect.gen(function* () {
      const seenSorts: string[] = [];
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "acme/web" }),
          project({ id: "api", repository: "acme/api" }),
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) => {
              seenSorts.push(input.sort);
              if (input.scope === "acme/web") {
                return Effect.succeed({
                  items: [
                    {
                      ...issue("old-created-recent-update"),
                      createdAt: "2026-07-06T01:00:00+02:00",
                      updatedAt: "2026-07-10T00:00:00Z",
                    },
                  ],
                  nextCursor: null,
                });
              }
              return Effect.succeed({
                items: [
                  {
                    ...issue("new-created-older-update"),
                    createdAt: "2026-07-05T23:30:00Z",
                    updatedAt: "2026-07-06T00:00:00Z",
                  },
                ],
                nextCursor: null,
              });
            },
          }),
        ],
      });

      const byCreated = yield* service.list({ state: "open", sort: "created" });
      expect(seenSorts).toEqual(["created", "created"]);
      expect(byCreated.entries.map((entry) => entry.key)).toEqual([
        "new-created-older-update",
        "old-created-recent-update",
      ]);

      seenSorts.length = 0;
      const byUpdated = yield* service.list({ state: "open" });
      expect(seenSorts).toEqual(["updated", "updated"]);
      expect(byUpdated.entries.map((entry) => entry.key)).toEqual([
        "old-created-recent-update",
        "new-created-older-update",
      ]);
    }),
  );
});
