import * as PlatformError from "effect/PlatformError";

const TAGS = new Map<string | undefined, PlatformError.SystemErrorTag>([
  ["ENOENT", "NotFound"],
  ["EACCES", "PermissionDenied"],
  ["EPERM", "PermissionDenied"],
  ["EEXIST", "AlreadyExists"],
  ["EISDIR", "BadResource"],
  ["ENOTDIR", "BadResource"],
  ["ELOOP", "BadResource"],
  ["EBUSY", "Busy"],
]);

/** The tag Effect's Node services give an error with `code`, so callers classify ours and theirs alike. */
export const systemErrorTag = (code: string | undefined): PlatformError.SystemErrorTag =>
  TAGS.get(code) ?? "Unknown";

/** Types the error of a Node file system call as `FileSystem` types the errors of its own calls. */
export const fileSystemFailure = (method: string, pathOrDescriptor: string) => (cause: unknown) => {
  const { code, syscall } = cause as NodeJS.ErrnoException;
  return PlatformError.systemError({
    _tag: systemErrorTag(code),
    module: "FileSystem",
    method,
    pathOrDescriptor,
    syscall,
    cause,
  });
};
