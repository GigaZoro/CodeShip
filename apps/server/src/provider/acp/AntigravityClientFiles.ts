import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { antigravityManagedPathState } from "./AntigravityProfilePaths.ts";

const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024;

function isInsideRoot(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** Resolve all symlinks, including the final component, before checking workspace containment. */
const resolveClientFilePath = Effect.fn("AntigravityClientFiles.resolveClientFilePath")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly cwd?: string | null;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly expectedToolPath?: string;
    readonly requestPath: string;
  }) {
    const { path } = input;
    const outside = EffectAcpErrors.AcpRequestError.invalidParams(
      `Path '${input.requestPath}' is outside the session workspace.`,
    );
    let resolved: string;
    if (path.isAbsolute(input.requestPath)) {
      resolved = path.resolve(input.requestPath);
    } else if (input.cwd !== null && input.cwd !== undefined) {
      resolved = path.resolve(input.cwd, input.requestPath);
    } else {
      return yield* outside;
    }
    // Canonicalize the deepest existing ancestor, so a link above missing directories cannot escape.
    let candidate = resolved;
    const missingSuffix: Array<string> = [];
    let real: string;
    while (true) {
      const canonical = yield* input.fileSystem.realPath(candidate).pipe(Effect.option);
      if (Option.isSome(canonical)) {
        real = path.join(canonical.value, ...missingSuffix);
        break;
      }
      // Walk up only past missing entries, never dangling or unreadable links.
      const entryExists = yield* input.fileSystem.readLink(candidate).pipe(
        Effect.as(true),
        Effect.catch(() => input.fileSystem.exists(candidate)),
        Effect.orElseSucceed(() => true),
      );
      const parent = path.dirname(candidate);
      if (entryExists || parent === candidate) return yield* outside;
      missingSuffix.unshift(path.basename(candidate));
      candidate = parent;
    }
    const roots = yield* Effect.forEach(input.allowedRoots, (root) =>
      input.fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root)),
    );
    if (real !== input.expectedToolPath && !roots.some((root) => isInsideRoot(path, root, real))) {
      return yield* outside;
    }
    return real;
  },
);

export const readAntigravityClientTextFile = Effect.fn("AntigravityClientFiles.readTextFile")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly cwd?: string | null;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly expectedToolPath?: string;
    readonly request: EffectAcpSchema.ReadTextFileRequest;
  }): Effect.fn.Return<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError> {
    const filePath = yield* resolveClientFilePath({ ...input, requestPath: input.request.path });
    const info = yield* input.fileSystem
      .stat(filePath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.resourceNotFound(
            `File '${input.request.path}' not found.`,
          ),
        ),
      );
    if (info.type !== "File" || Number(info.size) > CLIENT_FILE_MAX_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' is not a readable text file under ${CLIENT_FILE_MAX_BYTES} bytes.`,
      );
    }
    const bytes = yield* input.fileSystem
      .readFile(filePath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.internalError(`Could not read '${input.request.path}'.`),
        ),
      );
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () =>
        EffectAcpErrors.AcpRequestError.invalidParams(
          `File '${input.request.path}' is not a UTF-8 text file.`,
        ),
    });
    if (text.includes("\0")) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' contains binary data.`,
      );
    }
    const line = input.request.line ?? undefined;
    const limit = input.request.limit ?? undefined;
    if (line === undefined && limit === undefined) {
      return { content: text };
    }
    // ACP lines are 1-indexed. `limit` is a line count.
    const lines = text.split("\n");
    const start = Math.max(0, (line ?? 1) - 1);
    const end = limit === undefined ? lines.length : Math.min(lines.length, start + limit);
    return { content: lines.slice(start, end).join("\n") };
  },
);

const toolFileError = (instanceId: ProviderInstanceId, cause?: unknown) =>
  new ProviderSetupError({
    instanceId,
    operation: "start",
    retryable: false,
    detail:
      "Antigravity could not read its MCP tool files. Check the Antigravity profile folder permissions and sign in again.",
    cause,
  });

const isToolFile = (name: string) => /^[\w.-]+\.json$/u.test(name);

/** The sign-in shares the instance's history. Only that exact brain may be a native workspace. */
export const prepareAntigravityToolFiles = Effect.fn("AntigravityClientFiles.prepareToolFiles")(
  function* (instanceId: ProviderInstanceId, instanceDirectory: string, profileDirectory: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = path.dirname(instanceDirectory);
    const root = yield* fileSystem.realPath(parent);
    const acp = path.join(root, path.relative(parent, profileDirectory), "antigravity-acp");
    if ((yield* fileSystem.realPath(acp)) !== acp) return yield* toolFileError(instanceId);
    const localBrain = path.join(acp, "brain");
    const sharedBrain = path.join(
      root,
      path.basename(instanceDirectory),
      "antigravity-acp",
      "brain",
    );
    if (profileDirectory === instanceDirectory) {
      yield* fileSystem.makeDirectory(localBrain, { recursive: true, mode: 0o700 });
    }
    const brain = yield* fileSystem.realPath(localBrain);
    if (brain !== localBrain && brain !== sharedBrain) return yield* toolFileError(instanceId);

    // Older agents put the catalog inside the session's brain. Newer ones share it per login.
    const catalog = (root: string, ...prefix: string[]) => {
      const parts = [...prefix, "mcp", "t3-code"];
      const local = path.join(root === brain ? localBrain : acp, ...parts);
      const alias = path.join(profileDirectory, "antigravity-acp", path.relative(acp, local));
      return { root, parts, real: path.join(root, ...parts), local, alias };
    };
    const directories = (sessionId: string) => [
      ...(/^[\w-]+$/u.test(sessionId) ? [catalog(brain, sessionId)] : []),
      catalog(brain),
      catalog(acp),
    ];
    const read = (request: EffectAcpSchema.ReadTextFileRequest, sessionId: string | undefined) => {
      if (sessionId === undefined || request.sessionId !== sessionId) return undefined;
      const name = path.basename(request.path);
      if (!isToolFile(name)) return undefined;
      const directory = path.dirname(request.path);
      for (const { real, local, alias } of directories(sessionId)) {
        if (directory !== real && directory !== local && directory !== alias) continue;
        return readAntigravityClientTextFile({
          fileSystem,
          path,
          allowedRoots: [],
          expectedToolPath: path.join(real, name),
          request,
        });
      }
      return undefined;
    };
    const preflight = Effect.fn("AntigravityClientFiles.preflight")(
      function* (sessionId: string) {
        for (const entry of directories(sessionId)) {
          const state = yield* Effect.promise(() =>
            antigravityManagedPathState(entry.root, entry.parts, "directory"),
          );
          if (state._tag === "foreign") return yield* toolFileError(instanceId);
          if (state._tag === "absent") continue;
          for (const name of (yield* fileSystem.readDirectory(state.path)).filter(isToolFile)) {
            const probe = read({ sessionId, path: path.join(entry.alias, name) }, sessionId);
            if (!probe) return yield* toolFileError(instanceId);
            const result = yield* Effect.result(probe);
            if (Result.isSuccess(result)) return;
            // Chats on one login share this folder. One that opens now removes the tools it lacks,
            // so a listed file can be gone. Only a file that is still there must be readable.
            const file = yield* Effect.promise(() =>
              antigravityManagedPathState(entry.root, [...entry.parts, name], "file"),
            );
            if (file._tag !== "absent") return yield* result.failure;
          }
        }
      },
      Effect.mapError((error) => {
        const cause =
          error._tag === "ProviderSetupError" ? error : toolFileError(instanceId, error);
        return new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause });
      }),
    );
    return { additionalDirectory: brain === localBrain ? undefined : brain, preflight, read };
  },
  (effect, instanceId) =>
    effect.pipe(
      Effect.catchTags({
        PlatformError: (cause) => Effect.fail(toolFileError(instanceId, cause)),
      }),
    ),
);

export type AntigravityToolFiles = Effect.Success<ReturnType<typeof prepareAntigravityToolFiles>>;
