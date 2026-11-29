import * as Schema from "effect/Schema";

/** Explicit exemption from the per-repository concurrent implementation thread cap. */
export const RepoCapExemption = Schema.Literals(["broken_main", "incident"]);
export type RepoCapExemption = typeof RepoCapExemption.Type;

/**
 * Why a launch skipped the repository cap, recorded on the thread it created. `user_requested`
 * is derived by the server from the turn that asked; no caller can pass it.
 */
export const RepoCapBypass = Schema.Literals([...RepoCapExemption.literals, "user_requested"]);
export type RepoCapBypass = typeof RepoCapBypass.Type;

export const PASSIVE_THREAD_INTENTS = [
  "research",
  "review",
  "plan",
  "design",
  "brainstorm",
] as const;
export type PassiveThreadIntent = (typeof PASSIVE_THREAD_INTENTS)[number];

/** What a thread is for. A passive intent is stamped as the thread's tag and holds no repo slot. */
export const ThreadIntent = Schema.Literals(["implementation", ...PASSIVE_THREAD_INTENTS]);
export type ThreadIntent = typeof ThreadIntent.Type;

/** The passive intent a thread tag names, ignoring case and surrounding space. */
export const passiveIntentOfTag = (tag: string): PassiveThreadIntent | undefined => {
  const normalized = tag.trim().toLowerCase();
  return PASSIVE_THREAD_INTENTS.find((intent) => intent === normalized);
};

export const isPassiveThreadIntentTag = (tag: string): boolean =>
  passiveIntentOfTag(tag) !== undefined;

export const passiveIntentOf = (
  intent: ThreadIntent | undefined,
): PassiveThreadIntent | undefined =>
  intent === undefined || intent === "implementation" ? undefined : intent;
