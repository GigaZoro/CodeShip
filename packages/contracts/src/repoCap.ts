import * as Schema from "effect/Schema";

import { DelegatedTaskRole } from "./delegatedTaskRole.ts";

/** Explicit exemption from the per-repository concurrent implementation thread cap. */
export const RepoCapExemption = Schema.Literals(["broken_main", "incident"]);
export type RepoCapExemption = typeof RepoCapExemption.Type;

/**
 * Why a launch skipped the repository cap, recorded on the thread it created. `user_requested`
 * is derived by the server from the turn that asked; no caller can pass it.
 */
export const RepoCapBypass = Schema.Literals([...RepoCapExemption.literals, "user_requested"]);
export type RepoCapBypass = typeof RepoCapBypass.Type;

/**
 * A Priority 1 or blocking launch. Refused at a full repository cap or on a full machine, it holds
 * the next free slot or seat for the chat that asked, and ordinary starts leave room for it until
 * that chat uses it.
 */
export const RepoCapPriority = Schema.Literal("blocker");
export type RepoCapPriority = typeof RepoCapPriority.Type;

const PASSIVE_THREAD_INTENTS = ["research", "review", "plan", "design", "brainstorm"] as const;
export type PassiveThreadIntent = (typeof PASSIVE_THREAD_INTENTS)[number];

/** What a thread is for. A passive intent is stamped as the thread's tag and holds no repo slot. */
export const ThreadIntent = Schema.Literals(["implementation", ...PASSIVE_THREAD_INTENTS]);
export type ThreadIntent = typeof ThreadIntent.Type;

/** The passive intent a thread tag names, ignoring case and surrounding space. */
export const passiveIntentOfTag = (tag: string): PassiveThreadIntent | undefined => {
  const normalized = tag.trim().toLowerCase();
  return PASSIVE_THREAD_INTENTS.find((intent) => intent === normalized);
};

export const passiveIntentOf = (
  intent: ThreadIntent | undefined,
): PassiveThreadIntent | undefined =>
  intent === undefined || intent === "implementation" ? undefined : intent;

export type NonImplementationDelegatedRole = Exclude<DelegatedTaskRole, "implementation">;

/**
 * An explicit role other than implementation holds no repository slot. An omitted role still
 * takes one, since most delegates are asked to change code.
 */
export const isNonImplementationDelegatedRole = (
  role: DelegatedTaskRole | undefined,
): role is NonImplementationDelegatedRole => role !== undefined && role !== "implementation";

/** The tag that keeps a delegate of `role` off the repository slots. */
export const delegatedRoleTag = (role: NonImplementationDelegatedRole): string =>
  passiveIntentOfTag(role) ?? `delegate:${role}`;

const DELEGATED_ROLE_TAGS: ReadonlyArray<string> = DelegatedTaskRole.literals.flatMap((role) =>
  role === "implementation" || passiveIntentOfTag(role) !== undefined
    ? []
    : [delegatedRoleTag(role)],
);

/** Normalized tags that keep a thread off implementation seats and repository slots. */
export const NON_IMPLEMENTATION_TAGS: ReadonlyArray<string> = [
  ...PASSIVE_THREAD_INTENTS,
  ...DELEGATED_ROLE_TAGS,
];

/** A tag that keeps its thread off the repository slots: a passive intent or a delegate's role. */
export const isNonImplementationTag = (tag: string): boolean =>
  NON_IMPLEMENTATION_TAGS.includes(tag.trim().toLowerCase());
