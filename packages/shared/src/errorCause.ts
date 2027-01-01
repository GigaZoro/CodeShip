import * as Predicate from "effect/Predicate";

/** The first match among an error and what caused it. A cause that points back ends the walk. */
export function findCause<A extends object>(
  error: unknown,
  matches: (cause: object) => cause is A,
): A | undefined;
export function findCause(error: unknown, matches: (cause: object) => boolean): object | undefined;
export function findCause(error: unknown, matches: (cause: object) => boolean) {
  const seen = new Set<unknown>();
  for (let cause = error; Predicate.isObject(cause) && !seen.has(cause); cause = cause.cause) {
    seen.add(cause);
    if (matches(cause)) return cause;
  }
  return undefined;
}

/** Whether an error, or anything it was caused by, matches. */
export const causedBy = (error: unknown, matches: (cause: object) => boolean) =>
  findCause(error, matches) !== undefined;
