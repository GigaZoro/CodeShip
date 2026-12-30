import { PeerLandingVerdict, type PeerLandingReview } from "@t3tools/contracts/peerLink";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { McpClientSession } from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { instructionDigest } from "../orchestration-v2/reviewRecord.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Project from "../project/ProjectService.ts";
import { LANDING_REVIEW_PROGRAM } from "./landingReviewProgram.ts";

type Verdict = typeof PeerLandingVerdict.Type;
const isVerdict = Schema.is(PeerLandingVerdict);
export class LandingReview extends Context.Service<
  LandingReview,
  {
    readonly decide: (caller: McpClientSession, input: PeerLandingReview) => Effect.Effect<Verdict>;
  }
>()("t3/peer/LandingReview") {}

const make = Effect.gen(function* () {
  const identity = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* Project.ProjectService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const node = yield* HostProcess.ExecutablePath;
  const home = yield* HostProcess.HomeDirectory;

  const decide: LandingReview["Service"]["decide"] = Effect.fn("LandingReview.decide")(
    function* (caller, request): Effect.fn.Return<Verdict, unknown> {
      if (
        !caller.peerLink ||
        caller.peerEnvironmentId !== request.host ||
        request.origin !== (yield* identity.getEnvironmentId) ||
        request.origin === request.host
      )
        return "review service unavailable";
      const thread = yield* threads.getThreadShell(request.threadId);
      if (!thread || thread.deletedAt !== null) return "wrong review task";
      const project = yield* projects.getById(thread.projectId);
      if (Option.isNone(project)) return "wrong repository";
      const worktree = project.value.workspaceRoot;
      const remote = yield* runner.run({
        command: "git",
        args: ["remote", "get-url", "origin"],
        cwd: worktree,
        timeout: "5 seconds",
        maxOutputBytes: 4096,
      });
      if (
        remote.code !== 0 ||
        !remote.stdout.trim() ||
        instructionDigest(normalizeGitRemoteUrl(remote.stdout.trim())) !== request.repository
      )
        return "wrong repository";
      const result = yield* runner.run({
        command: node,
        args: ["--input-type=module", "-e", LANDING_REVIEW_PROGRAM],
        env: { ELECTRON_RUN_AS_NODE: "1" },
        cwd: home,
        stdin: JSON.stringify({ dbPath, worktree, request }),
        timeout: "15 seconds",
        maxOutputBytes: 4096,
      });
      if (result.code !== 0 || !isVerdict(result.stdout)) return "review service unavailable";
      return result.stdout;
    },
    Effect.catch(() => Effect.succeed("review service unavailable" as const)),
  );
  return LandingReview.of({ decide });
});

export const layer = Layer.effect(LandingReview, make);
