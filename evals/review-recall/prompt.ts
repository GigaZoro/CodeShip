import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";
import { numberedDiff, type DiffFile } from "./diff.ts";
import { SEVERITIES } from "./grade.ts";

/**
 * What `delegate_task` role "review" sends its reviewer: the product's role line around a task. The
 * coordinator writes the task in the product, so the eval writes its own, the same for every route.
 */
export const reviewPrompt = (files: ReadonlyArray<DiffFile>) =>
  taskPrompt({
    role: "review",
    task: [
      "Review the change below for defects before it lands. You have only this diff: run no tools and read no files.",
      "Each line is prefixed with its line number in the changed file; removed lines have none.",
      `Reply with only this JSON: {"findings":[{"file":"<path as in the diff>","line":<line number in the changed file>,"severity":"${SEVERITIES.join("|")}","summary":"<one sentence>"}]}`,
      'Use "nit" for anything that should not block landing. Reply {"findings":[]} when nothing is wrong.',
      "",
      numberedDiff(files),
    ].join("\n"),
  });
