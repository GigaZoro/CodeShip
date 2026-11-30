import { useAtomValue } from "@effect/atom-react";
import {
  deriveChatOrigin,
  resolveChatOriginView,
  type ChatOriginView,
} from "@t3tools/client-runtime/chat-origin";
import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { useThreadTitle } from "../../state/entities";
import { serverEnvironment } from "../../state/server";

// A string result keeps a screen from re-rendering when an unrelated task changes.
const scheduledTaskTitleAtom = Atom.family((key: string) => {
  const [environmentId, taskId] = JSON.parse(key) as [EnvironmentId, ScheduledTaskId];
  return Atom.make((get): string | null => {
    const tasks = AsyncResult.getOrElse(
      get(serverEnvironment.scheduledTasksLive({ environmentId, input: {} })),
      () => null,
    )?.tasks;
    return tasks?.find((task) => task.id === taskId)?.title ?? null;
  }).pipe(Atom.withLabel(`mobile:scheduled-task-title:${key}`));
});

const NO_TASK_TITLE_ATOM = Atom.make<string | null>(null);

/** Where a chat came from. Subscribes to its parent's title and its task's title only. */
export function useChatOrigin(
  thread: Parameters<typeof deriveChatOrigin>[0] | null,
): ChatOriginView {
  const origin = thread === null ? null : deriveChatOrigin(thread);
  const parentTitle = useThreadTitle(origin?.kind === "parent" ? origin.parentRef : null);
  const taskId = origin?.kind === "scheduled" ? origin.scheduledTaskId : null;
  const taskTitle = useAtomValue(
    thread === null || taskId === null
      ? NO_TASK_TITLE_ATOM
      : scheduledTaskTitleAtom(JSON.stringify([thread.environmentId, taskId])),
  );
  return resolveChatOriginView(origin, { parentTitle, taskTitle });
}
