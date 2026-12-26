import { threadIssueKeyOf, type ThreadIssueLink } from "@t3tools/contracts";
import { t } from "@t3tools/shared/i18n";
import type { NestedChatRow } from "./chatNesting.ts";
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

/** Only roots can choose a stream. Order the bounded reads by identity so activity cannot
 * displace another family or remount an unchanged set of subscriptions. */
export function workstreamIssueTargets(roots: readonly Chat[]) {
  const targets = new Map<string, Target>();
  for (const chat of roots) {
    const link = linkedIssue(chat);
    if (!link) continue;
    targets.set(readKey(chat, link), { environmentId: chat.environmentId, link });
  }
  const keys = [...targets.keys()].sort().slice(0, 32);
  return {
    targets: new Map(keys.map((key) => [key, targets.get(key)!])),
    limited: targets.size > keys.length,
  };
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
    const canonical = (name ?? label).toLowerCase().replace(/[-_ ]+/g, " ");
    const choices = name ? named : themes;
    if (canonical === "delivery speed") choices.set("delivery", t("Delivery speed"));
    else if (canonical === "token optimization") choices.set("tokens", t("Token optimization"));
    else if (canonical === "landing") choices.set("landing", t("Landing"));
    else if (canonical === "scheduled work") choices.set("scheduled", t("Scheduled work"));
    else if (/^lane [a-z0-9]+$/.test(canonical))
      (name ? named : lanes).set(canonical, name ?? label);
    else if (name) named.set("named:" + name.toLowerCase(), name);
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

/** The same fully expanded rows that chose the label reads keep a family in its root's stream. */
export function groupChatWorkstreams(
  rows: readonly Pick<NestedChatRow<Chat>, "thread" | "depth">[],
  labels: ReadonlyMap<string, readonly string[]>,
): ChatWorkstream[] {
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
