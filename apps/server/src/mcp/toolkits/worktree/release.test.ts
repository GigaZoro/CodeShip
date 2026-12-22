// `t3_worktree_release` through its real access declaration, the real WorktreeMcpService, the
// real ownership store and release judge over a file database, and real Git; only the
// orchestrator's thread records are stand-ins.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { WorktreeMcpReleaseResult } from "@t3tools/contracts/worktreeMcp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../../../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as WorktreeOwnershipStoreLayer from "../../../workspace/WorktreeOwnershipStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import * as WorktreeHandlers from "./handlers.ts";
import { WorktreeToolkit } from "./tools.ts";

const ownerId = ThreadId.make("thread:release-owner");
const ownerRunId = RunId.make("run:release-owner");
const otherId = ThreadId.make("thread:release-other");

interface Fixture {
  /** Another unsettled thread on the same checkout, outside the owner's family. */
  readonly independentCoOwner?: boolean;
  /** The checkout has a commit the remote's default branch lacks. */
  readonly unlanded?: boolean;
  readonly subagent?: boolean;
}

const releaseFrom = (fixture: Fixture) => {
  const worktreePaths = new Map<ThreadId, string>();
  const shell = (id: ThreadId) => ({
    ...McpToolAccessTestkit.liveThreadShell(id),
    title: id === ownerId ? "Release owner" : "Reconnect metrics follow-up",
    branch: "feature",
    worktreePath: worktreePaths.get(id) ?? null,
  });
  const run = { id: ownerRunId, ordinal: 1 } as unknown as OrchestrationV2Run;
  const threadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (id) => Effect.succeed(shell(id)),
    getThreadRecords: (id) =>
      Effect.succeed({
        ...McpToolAccessTestkit.idleThreadProjection(shell(id)),
        runs: id === ownerId ? [run] : [],
      }),
  });
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-release-tool-" });
  const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const infrastructure = Layer.mergeAll(
    GitVcsDriver.layer,
    WorktreeOwnershipStoreLayer.layer.pipe(Layer.provideMerge(SqlitePersistence.layerConfig)),
  ).pipe(Layer.provideMerge(config), Layer.provideMerge(platform));
  const service = WorktreeMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        threadManagement,
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(GitWorkflowService.GitWorkflowService)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
        Layer.mock(TaskFolders.TaskFolders)({ find: () => Effect.succeed(null) }),
        ServerSettings.layerTest({}),
      ),
    ),
  );
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:release"),
    requestNamespace: "provider-session:release",
    thread: {
      threadId: ownerId,
      providerSessionId: "provider-session:release",
      providerInstanceId: ProviderInstanceId.make("codex"),
      ...(fixture.subagent ? { subagent: true } : {}),
    },
    client: undefined,
    capabilities: new Set(["worktree"]),
    issuedAt: 0,
  };

  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const sql = yield* SqlClient.SqlClient;
    const store = yield* WorktreeOwnershipStoreLayer.WorktreeOwnershipStore;
    const tmp = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-release-repo-" }),
    );
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      driver.execute({ operation: "release-test", cwd, args });
    const project = path.join(tmp, "project");
    const checkout = path.join(tmp, "worktree");
    yield* fileSystem.makeDirectory(project, { recursive: true });
    yield* git(project, "init", "-b", "main");
    yield* git(project, "config", "user.email", "release@example.test");
    yield* git(project, "config", "user.name", "Release");
    yield* fileSystem.writeFileString(path.join(project, "README.md"), "project\n");
    yield* git(project, "add", ".");
    yield* git(project, "commit", "-m", "initial");
    yield* git(project, "update-ref", "refs/remotes/origin/main", "HEAD");
    yield* git(project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    yield* git(project, "worktree", "add", "-b", "feature", checkout);
    if (fixture.unlanded) {
      yield* fileSystem.writeFileString(path.join(checkout, "change.txt"), "unlanded\n");
      yield* git(checkout, "add", ".");
      yield* git(checkout, "commit", "-m", "unlanded");
    }

    const owners = fixture.independentCoOwner ? [ownerId, otherId] : [ownerId];
    for (const id of owners) {
      worktreePaths.set(id, checkout);
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, provider_instance_id,
          runtime_mode, interaction_mode, active_provider_thread_id,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${id}, 'project:mcp-test', ${id}, 'codex', 'codex',
          'full-access', 'default', NULL,
          '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z', NULL, NULL,
          ${JSON.stringify({
            worktreePath: checkout,
            branch: "feature",
            lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
            archivedAt: null,
            settledOverride: null,
          })}
        )
      `;
    }
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${ownerRunId}, ${ownerId}, 1, 'codex', 'completed',
        '2026-12-15T00:00:00Z', '2026-12-15T00:01:00Z', '{}')
    `;

    const toolkit = yield* WorktreeToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(WorktreeHandlers.layer)),
    );
    const result = yield* toolkit.handle("t3_worktree_release", {}).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (results) =>
          results.at(-1)?.result as WorktreeMcpReleaseResult & {
            readonly code?: string;
            readonly message?: string;
          },
      ),
      Effect.orDie,
    );
    const queued = yield* store.getWorkspace(checkout);
    return { result, queued, checkout };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        service,
        threadManagement,
        Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
      ).pipe(Layer.provideMerge(infrastructure)),
    ),
    Effect.scoped,
  );
};

it.live("t3_worktree_release queues this thread's landed checkout in one call", () =>
  Effect.gen(function* () {
    const { result, queued, checkout } = yield* releaseFrom({});

    assert.strictEqual(result.status, "queued", JSON.stringify(result));
    assert.strictEqual(result.durableRef, "refs/remotes/origin/main");
    assert.deepEqual(result.coOwners, []);
    assert.strictEqual(queued?.releaseStage, "queued");
    assert.include(queued?.requestJson ?? "", checkout);
  }),
);

it.live("t3_worktree_release names an independent co-owner and queues nothing", () =>
  Effect.gen(function* () {
    const { result, queued } = yield* releaseFrom({ independentCoOwner: true });

    assert.strictEqual(result.status, "blocked", JSON.stringify(result));
    assert.deepEqual(result.coOwners, [
      { threadId: otherId, title: "Reconnect metrics follow-up", relationship: "independent" },
    ]);
    assert.isNull(queued?.requestJson ?? null);
  }),
);

it.live("t3_worktree_release refuses a HEAD the durable ref does not contain", () =>
  Effect.gen(function* () {
    const { result, queued } = yield* releaseFrom({ unlanded: true });

    assert.strictEqual(result.code, "invalid_request", JSON.stringify(result));
    assert.include(result.message, "HEAD is not on refs/remotes/origin/main");
    assert.isNull(queued?.requestJson ?? null);
  }),
);

it.live("t3_worktree_release refuses a subagent working in its parent's checkout", () =>
  Effect.gen(function* () {
    const { result, queued } = yield* releaseFrom({ subagent: true });

    assert.strictEqual(result.code, "capability_denied", JSON.stringify(result));
    assert.isNull(queued?.requestJson ?? null);
  }),
);
