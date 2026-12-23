import { defineRule, type ESTree } from "@oxlint/plugins";

const physicalClass =
  /(?:^|:)!?-?(?:(?:(?:scroll-)?(?:ml|mr|pl|pr)|left|right)-(?:\d[\d./]*|px|auto|full|\[.+\]|\(.+\))|(?:text|float|clear)-(?:left|right)|(?:border-[lr]|rounded-[tb]?[lr])(?:-.+)?)!?$/u;

export default defineRule({
  meta: {
    type: "problem",
    docs: { description: "Use logical placement for chat content in both text directions." },
  },
  create(context) {
    function check(node: ESTree.Node, value: string) {
      for (const token of value.split(/\s+/u)) {
        if (physicalClass.test(token)) {
          context.report({
            node,
            message: 'Use inline start or end in place of the physical class "' + token + '".',
          });
        }
      }
    }
    return {
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked ?? node.value.raw);
      },
    };
  },
});
