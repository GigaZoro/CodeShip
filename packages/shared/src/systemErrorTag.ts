import type * as PlatformError from "effect/PlatformError";

const TAGS: Partial<Record<string, PlatformError.SystemErrorTag>> = {
  ENOENT: "NotFound",
  EACCES: "PermissionDenied",
  EPERM: "PermissionDenied",
  EEXIST: "AlreadyExists",
  EISDIR: "BadResource",
  ENOTDIR: "BadResource",
  ELOOP: "BadResource",
  EBUSY: "Busy",
};

/** The tag Effect's Node services give an error with `code`, so callers classify ours and theirs alike. */
export const systemErrorTag = (code: string | undefined): PlatformError.SystemErrorTag =>
  TAGS[code ?? ""] ?? "Unknown";
