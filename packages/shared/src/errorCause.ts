import * as Predicate from "effect/Predicate";

/** Whether an error, or anything it was caused by, matches. A cause that points back ends the walk. */
export function causedBy(error: unknown, matches: (cause: object) => boolean): boolean {
  const seen = new Set<unknown>();
  for (let cause = error; Predicate.isObject(cause) && !seen.has(cause); cause = cause.cause) {
    seen.add(cause);
    if (matches(cause)) return true;
  }
  return false;
}
