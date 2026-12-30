import { PeerLandingVerdict, PeerLandingReview } from "@t3tools/contracts/peerLink";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { McpClientSession } from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Project from "../project/ProjectService.ts";
import { LANDING_REVIEW_PROGRAM } from "./landingReviewProgram.ts";

type Verdict = typeof PeerLandingVerdict.Type;
const isVerdict = Schema.is(PeerLandingVerdict);
const isProcessError = Schema.is(ProcessRunner.ProcessRunError);
const encodeInput = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      dbPath: Schema.String,
      worktree: Schema.String,
      request: PeerLandingReview,
    }),
  ),
);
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
  const digest = yield* Digest.Digest;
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
      const remote = yield* runner
        .run({
          command: "git",
          args: ["remote", "get-url", "origin"],
          cwd: worktree,
          timeout: "5 seconds",
          maxOutputBytes: 4096,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logError("Could not read the review project's origin.", {
              reason: error._tag,
            }).pipe(Effect.as(null)),
          ),
        );
      if (!remote) return "review service unavailable";
      if (remote.code !== 0 || !remote.stdout.trim()) {
        yield* Effect.logError("Could not read the review project's origin.", {
          exit: remote.code,
        });
        return "wrong repository";
      }
      const repository = normalizeGitRemoteUrl(remote.stdout.trim());
      const key = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(repository));
      if (key !== request.repository) return "wrong repository";
      const result = yield* runner.run({
        command: node,
        args: ["--input-type=module", "-e", LANDING_REVIEW_PROGRAM],
        env: { ELECTRON_RUN_AS_NODE: "1" },
        cwd: home,
        stdin: yield* encodeInput({ dbPath, worktree, request }),
        timeout: "15 seconds",
        maxOutputBytes: 4096,
      });
      if (result.code !== 0 || !isVerdict(result.stdout)) {
        // The child's diagnostics can include paths, records and command arguments.
        yield* Effect.logError("Landing review verifier failed.", {
          exit: result.code,
          reason: result.code === 0 ? "invalid verdict" : "verifier exited",
        });
        return "review verifier failed";
      }
      return result.stdout;
    },
    Effect.catch((error) => {
      const processError = isProcessError(error);
      const verdict: Verdict = processError
        ? error._tag === "ProcessTimeoutError"
          ? "review verifier timed out"
          : "review verifier failed"
        : "review service unavailable";
      return Effect.logError("Could not verify the landing review.", {
        reason: error instanceof Error ? error.name : verdict,
      }).pipe(Effect.as(verdict));
    }),
  );
  return LandingReview.of({ decide });
});

export const layer = Layer.effect(LandingReview, make);
