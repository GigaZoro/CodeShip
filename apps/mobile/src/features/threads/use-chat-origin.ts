import { useAtomValue } from "@effect/atom-react";
import { chatOriginText, deriveChatOrigin } from "@t3tools/client-runtime/chat-origin";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScheduledTaskId, ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { useThreadShell } from "../../state/entities";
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

export interface ChatOriginView {
  /** The parent chat to open, once its shell is loaded here. */
  readonly parentRef: ScopedThreadRef | null;
  readonly text: string | null;
}

/** Where a chat came from. Subscribes to its parent's shell and its task's title only. */
export function useChatOrigin(
  thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "launchedFrom" | "forkedFrom" | "scheduledTaskId"
  > | null,
): ChatOriginView {
  const origin = thread === null ? null : deriveChatOrigin(thread);
  const parentRef =
    thread !== null && origin?.kind === "parent"
      ? scopeThreadRef(thread.environmentId, origin.parentThreadId)
      : null;
  const parent = useThreadShell(parentRef);
  const taskId = origin?.kind === "scheduled" ? origin.scheduledTaskId : null;
  const taskTitle = useAtomValue(
    thread === null || taskId === null
      ? NO_TASK_TITLE_ATOM
      : scheduledTaskTitleAtom(JSON.stringify([thread.environmentId, taskId])),
  );
  return {
    parentRef: parent === null ? null : parentRef,
    text:
      origin === null
        ? null
        : chatOriginText(origin, { parentTitle: parent?.title ?? null, taskTitle }),
  };
}
