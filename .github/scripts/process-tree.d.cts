import type * as NodeChildProcess from "node:child_process";

export function spawnTree(
  command: string,
  args: readonly string[],
  options?: NodeChildProcess.SpawnOptions & { readonly endOnExit?: boolean },
): {
  readonly child: NodeChildProcess.ChildProcess;
  readonly stop: () => void;
  readonly done: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stopped: boolean;
  }>;
  readonly group: number | null;
};
