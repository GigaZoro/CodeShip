import { defineRule, type ESTree } from "@oxlint/plugins";

function isIcon(node: ESTree.Node): boolean {
  if (node.type === "JSXExpressionContainer") return isIcon(node.expression);
  if (node.type === "ConditionalExpression")
    return isIcon(node.consequent) && isIcon(node.alternate);
  if (node.type !== "JSXElement") return false;
  const name = node.openingElement.name;
  return name.type === "JSXIdentifier" && (name.name === "svg" || name.name.endsWith("Icon"));
}

export default defineRule({
  meta: { type: "problem", docs: { description: "Keep icon-only chat buttons square." } },
  create(context) {
    return {
      JSXElement(node) {
        const { name, attributes } = node.openingElement;
        if (name.type !== "JSXIdentifier" || name.name !== "Button") return;
        const size = attributes.find(
          (attribute) => attribute.type === "JSXAttribute" && attribute.name.name === "size",
        );
        if (size?.type !== "JSXAttribute") return;
        const value =
          size.value?.type === "JSXExpressionContainer" ? size.value.expression : size.value;
        if (value?.type !== "Literal" || value.value !== "xs") return;
        // A trigger can supply the Button as its render prop and own the icon itself.
        const attribute =
          node.parent?.type === "JSXExpressionContainer" ? node.parent.parent : null;
        const trigger =
          attribute?.type === "JSXAttribute" &&
          attribute.name.name === "render" &&
          attribute.parent?.type === "JSXOpeningElement"
            ? attribute.parent.parent
            : null;
        const content = trigger?.type === "JSXElement" ? trigger.children : node.children;
        const children = content.filter(
          (child) =>
            !(child.type === "JSXText" && child.value.trim() === "") &&
            !(
              child.type === "JSXExpressionContainer" &&
              child.expression.type === "JSXEmptyExpression"
            ),
        );
        if (children.length === 1 && isIcon(children[0]!)) {
          context.report({
            node: size,
            message: 'Use size="icon-xs" when the button contains only an icon.',
          });
        }
      },
    };
  },
});
