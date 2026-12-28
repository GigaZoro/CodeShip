import { defineRule } from "@oxlint/plugins";

import { isIdentifier, unwrapExpression } from "../utils.ts";

const message =
  "This worker starts processes without the server's Windows spawn lock, so a child another thread starts at the same moment can inherit its pipes and hold their output open. Put ${lockedSource} from process/windowsSpawnLock.ts in the source, start each process through startAlone() or whenAlone(), pass joinWindowsSpawnLock() as workerData.lock, and call freeWindowsSpawnLock when the worker ends.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require worker sources that start processes to take the Windows spawn lock every other thread takes.",
    },
  },
  create(context) {
    return {
      TemplateLiteral(node) {
        const text = node.quasis.map((quasi) => quasi.value.cooked ?? "").join("");
        if (
          text.includes("worker_threads") &&
          text.includes("child_process") &&
          !node.expressions.some((expression) =>
            isIdentifier(unwrapExpression(expression), "lockedSource"),
          )
        ) {
          context.report({ node, message });
        }
      },
    };
  },
});
