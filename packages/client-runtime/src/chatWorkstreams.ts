import { threadIssueKeyOf, type ThreadIssueLink } from "@t3tools/contracts";
import { t } from "@t3tools/shared/i18n";
import { nestChatRows } from "./chatNesting.ts";
import { chatParentRef } from "./chatOrigin.ts";
import { scopedThreadKey, scopeThreadRef } from "./environment/scoped.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { resolveThreadStatus } from "./state/threadStatus.ts";

type Chat = EnvironmentThreadShell;
type Target = { environmentId: Chat["environmentId"]; link: ThreadIssueLink };

// A number alone cannot select a tracker account or authorize a lookup. Even with a key,
// two organizations may use the same number on links attached to one chat.
function linkedIssue(chat: Chat) {
  const links = chat.issues ?? [];
  const matches = chat.workKey?.startsWith("AB#")
    ? links.filter((link) => link.tracker === "azure-devops" && "AB#" + link.key === chat.workKey)
    : links;
  return matches.length === 1 ? matches[0] : undefined;
}

function readKey(chat: Chat, link: ThreadIssueLink) {
  return JSON.stringify([chat.environmentId, link.projectId, threadIssueKeyOf(link)]);
}

/** Only an open workstream view needs issue reads. Bound the number of distinct cache entries. */
export function workstreamIssueTargets(threads: readonly Chat[]) {
  const targets = new Map<string, Target>();
  for (const chat of threads) {
    const link = linkedIssue(chat);
    if (!link) continue;
    targets.set(readKey(chat, link), { environmentId: chat.environmentId, link });
    if (targets.size === 32) break;
  }
  return targets;
}

interface Stream {
  readonly key: string;
  readonly label: string;
}

function labelStream(labels: readonly string[]): Stream | undefined {
  const named = new Map<string, string>();
  const themes = new Map<string, string>();
  const lanes = new Map<string, string>();
  for (const raw of labels) {
    const label = raw.trim();
    const name = /^workstream:\s*(.{1,60})$/i.exec(label)?.[1];
    if (name) named.set("named:" + name.toLowerCase(), name);
    const canonical = label.toLowerCase().replace(/[-_ ]+/g, " ");
    if (canonical === "delivery speed") themes.set("delivery", t("Delivery speed"));
    if (canonical === "token optimization") themes.set("tokens", t("Token optimization"));
    if (canonical === "landing") themes.set("landing", t("Landing"));
    if (/^lane [a-z0-9]+$/.test(canonical)) lanes.set(canonical, label);
  }
  for (const choices of [named, themes, lanes]) {
    if (choices.size > 1) return unclassified();
    for (const [key, label] of choices) return { key, label };
  }
  return undefined;
}

function unclassified() {
  return { key: "unclassified", label: t("Unclassified") };
}

function streamOf(chat: Chat, labels: ReadonlyMap<string, readonly string[]>): Stream {
  const link = linkedIssue(chat);
  if (link) {
    const stream = labelStream(labels.get(readKey(chat, link)) ?? []);
    if (stream) return stream;
  }
  if (chat.kind === "landing") return { key: "landing", label: t("Landing") };
  if (chat.scheduledTaskId != null || chat.workKey?.startsWith("process:")) {
    return { key: "scheduled", label: t("Scheduled work") };
  }
  return unclassified();
}

export interface ChatWorkstream extends Stream {
  readonly threads: Chat[];
  working: number;
  reviews: number;
  landing: number;
  oldest: string;
}

const keyOf = (chat: Chat) => scopedThreadKey(scopeThreadRef(chat.environmentId, chat.id));
const parentKeyOf = (chat: Chat) => {
  const parent = chatParentRef(chat);
  return parent === null ? null : scopedThreadKey(parent);
};

/** The caller has already separated manual folders and shelves. The root chooses its family's
 * stream, even while the child is in a different stage or the rows arrive out of order. */
export function groupChatWorkstreams(
  threads: readonly Chat[],
  labels: ReadonlyMap<string, readonly string[]>,
  nest: boolean,
): ChatWorkstream[] {
  const rows = nest
    ? nestChatRows(
        threads,
        { keyOf, parentKeyOf },
        { openState: new Map(threads.map((thread) => [keyOf(thread), true])) },
      )
    : threads.map((thread) => ({ thread, depth: 0 }));
  const groups = new Map<string, ChatWorkstream>();
  let current: ChatWorkstream | undefined;
  for (const { thread, depth } of rows) {
    if (depth === 0 || !current) {
      const stream = streamOf(thread, labels);
      current = groups.get(stream.key);
      if (!current) {
        current = {
          ...stream,
          threads: [],
          working: 0,
          reviews: 0,
          landing: 0,
          oldest: thread.createdAt,
        };
        groups.set(stream.key, current);
      }
    }
    current.threads.push(thread);
    if (thread.createdAt < current.oldest) current.oldest = thread.createdAt;
    if (thread.kind === "review") current.reviews++;
    else if (thread.kind === "landing") current.landing++;
    else if (resolveThreadStatus(thread) === "working") current.working++;
  }
  return [...groups.values()].sort(
    (a, b) => Number(a.key === "unclassified") - Number(b.key === "unclassified"),
  );
}
