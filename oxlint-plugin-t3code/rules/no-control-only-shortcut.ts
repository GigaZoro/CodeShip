import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { calleeName, resolveStringValue } from "../utils.ts";

const KEY_CALLS = new Set(["press", "down", "up", "keyboard"]);
// `Control+f` in Playwright's spelling, `{Control>}f{/Control}` in user-event's.
const CONTROL_CHORD = /(?:^|\+)Control(?:Left|Right)?(?:\+|$)|\{Control>?\}/u;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow pressing Control alone in tests of the whole app; its shortcuts are bound to `mod`, which is Cmd on a Mac.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      CallExpression(node) {
        const name = calleeName(sourceCode, node.callee);
        if (Option.isNone(name) || !KEY_CALLS.has(name.value)) return;
        const [keys] = node.arguments;
        if (
          !Option.exists(resolveStringValue(sourceCode, keys), (value) => CONTROL_CHORD.test(value))
        ) {
          return;
        }
        context.report({
          node: keys ?? node,
          message:
            "The app's shortcuts are bound to `mod`: Ctrl on Linux and Windows, Cmd on a Mac. Press `ControlOrMeta+…`, or pick the key with isMacPlatform, so the test passes on both. Where the key is Ctrl on every system, disable this rule on the line and say why.",
        });
      },
    };
  },
});
