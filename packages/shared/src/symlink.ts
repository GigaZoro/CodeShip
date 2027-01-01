// @effect-diagnostics nodeBuiltinImport:off - only Node's native realpath follows links as the OS does.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { systemErrorTag } from "@t3tools/shared/systemErrorTag";

const MAX_SYMLINK_HOPS = 40;

// Windows answers EISDIR for any file on a volume that has no links, such as exFAT.
const isNotASymlink = (error: PlatformError.PlatformError) =>
  error.reason._tag === "NotFound" ||
  (error.cause instanceof Error &&
    "code" in error.cause &&
    (error.cause.code === "EINVAL" || error.cause.code === "EISDIR"));

/**
 * Where the OS finds `filePath`. `FileSystem.realPath` can drop `link/..` from a path or from a
 * link's text; the OS goes to the parent of the directory that the link leads to.
 */
export const realPath = (filePath: string) =>
  Effect.callback<string, PlatformError.PlatformError>((resume) => {
    NodeFS.realpath.native(filePath, (cause, resolved) => {
      resume(
        cause
          ? Effect.fail(
              PlatformError.systemError({
                _tag: systemErrorTag(cause.code),
                module: "FileSystem",
                method: "realPath",
                pathOrDescriptor: filePath,
                cause,
              }),
            )
          : Effect.succeed(resolved),
      );
    });
  });

/** Joins a link's text to the directory it is relative to, asking the OS where each `..` leads. */
// Runs inside symlink.resolveSymlinkTarget's span for each link hop.
const followLinkText = Effect.fnUntraced(function* (directory: string, text: string) {
  const path = yield* Path.Path;
  const { root } = path.parse(text);
  let current = path.resolve(directory, root);
  for (const segment of text.slice(root.length).split(path.sep)) {
    current =
      segment === ".." ? yield* realPath(`${current}${path.sep}..`) : path.join(current, segment);
  }
  return current;
});

/**
 * Atomic writers rename onto this path so a linked file keeps its link. Fails
 * on a cycle, an overly long chain, or an unreadable link rather than handing
 * back a link that a rename would replace. Fails with `NotFound` when a link
 * leaves a missing folder through `..`: only that folder knows where it leads.
 */
export const resolveSymlinkTarget = Effect.fn("symlink.resolveSymlinkTarget")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(filePath);
  // The terminal file needs a probe after the last permitted link is followed.
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
    const link = yield* fs.readLink(current).pipe(
      Effect.asSome,
      Effect.catchIf(isNotASymlink, () => Effect.succeedNone),
    );
    if (Option.isNone(link)) {
      return current;
    }
    // A relative target is relative to where the link really lives, which
    // differs from its lexical parent when that parent is itself a symlink.
    current = yield* followLinkText(yield* realPath(path.dirname(current)), link.value);
  }
  return yield* PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method: "readLink",
    description: "Too many levels of symbolic links",
    pathOrDescriptor: filePath,
  });
});
