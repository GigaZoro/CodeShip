import {
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as WorkerProcessSpawner from "../process/WorkerProcessSpawner.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as CheckoutCloner from "../vcs/CheckoutCloner.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { layerLiftedProcessDeadlines } from "../testUtils/liftedProcessDeadlines.ts";

// No project in these tests tracks a repository, so no thread works in a task folder.
export const layerNoTaskFolders = Layer.mock(TaskFolders.TaskFolders)({
  plan: () => Effect.succeed(null),
  find: () => Effect.succeed(null),
});

export const layer = Layer.mergeAll(
  WorktreeSetupTracker.layer,
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
    runForThread: () => Effect.succeed({ status: "no-script" }),
  }),
  layerNoTaskFolders,
  Layer.mock(GitWorkflow.GitWorkflowService)({
    pruneWorktrees: () => Effect.void,
    createWorktree: () => Effect.succeed({} as never),
  }),
  Layer.mock(ProjectService.ProjectService)({
    getById: () => Effect.succeedNone,
  }),
  Layer.mock(TerminalManager.TerminalManager)({
    activeWorkspaces: Effect.succeed([]),
  }),
);

/** Picks the Git starts the computer refuses, by error code: EAGAIN has no process left. */
export const RefusedGitStart = Context.Reference<
  (args: ReadonlyArray<string>) => "EAGAIN" | "EACCES" | undefined
>("t3/test/RefusedGitStart", { defaultValue: () => () => undefined });

// Around `layerCommands`, not under it: on Windows that is a worker which ignores the spawner it is
// given, so a refusal below it would never be asked.
const layerGitSpawner = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, (real) =>
    ChildProcessSpawner.make((command) =>
      Effect.flatMap(RefusedGitStart, (refusalOf) => {
        const code =
          ChildProcess.isStandardCommand(command) &&
          /(?:^|[\\/])git(?:\.exe)?$/i.test(command.command)
            ? refusalOf(command.args.map(String))
            : undefined;
        return code === undefined
          ? real.spawn(command)
          : Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "spawn",
                pathOrDescriptor: "git",
                cause: Object.assign(new Error(`spawn git ${code}`), { code }),
              }),
            );
      }),
    ),
  ),
).pipe(Layer.provide(WorkerProcessSpawner.layerCommands));

/**
 * The driver of `layerRealGit`. A layer built inside such a test uses this one, so that both share
 * the driver built for the real platform, even in an effect that runs as another.
 */
export const layerRealGitDriver = Layer.effect(GitVcsDriver.GitVcsDriver, GitVcsDriver.make).pipe(
  Layer.provide(CheckoutCloner.layer),
  Layer.provide(layerGitSpawner),
);

const layerRealVcsProcess = Layer.effect(VcsProcess.VcsProcess, VcsProcess.make).pipe(
  Layer.provide(Layer.effect(ProcessRunner.ProcessRunner, ProcessRunner.make())),
  Layer.provide(layerGitSpawner),
);

// Keep repository detection, branch selection and worktree creation on the real Git path.
export const layerRealGit = GitWorkflow.layer.pipe(
  Layer.provide(GitManager.layer),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
        resolveLink: () => undefined,
        resolve: ({ cwd }) =>
          Effect.fail(
            new SourceControlProviderError({
              provider: SourceControlProviderKind.make("unknown"),
              operation: "resolve",
              cwd,
              detail: "No source control provider in tests",
            }),
          ),
      }),
      Layer.mock(TextGeneration.TextGeneration)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
      Layer.mock(ProjectStore.ProjectStoreV2)({}),
      Layer.mock(PullRequestService.PullRequestService)({}),
      ServerSettings.layerTest(),
    ),
  ),
  Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer))),
  Layer.provideMerge(Layer.mergeAll(layerRealGitDriver, layerRealVcsProcess)),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-recreate-" })),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerLiftedProcessDeadlines),
  ),
);
