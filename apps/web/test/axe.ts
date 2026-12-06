import axe from "axe-core";
import { expect } from "vite-plus/test";

/**
 * The accessibility rules `element` breaks once its opening animation has finished, as shown and
 * again without the decorative grain, which otherwise leaves contrast unjudged. Text whose
 * contrast still cannot be judged counts too.
 */
export async function axeViolations(element: Element) {
  // axe measures contrast from what is painted, so text still fading in reads as low contrast.
  await expect.poll(() => element.getAnimations({ subtree: true }).length).toBe(0);
  // A rendered fragment has no page landmarks around it.
  const options = { rules: { region: { enabled: false } } };
  const asShown = await axe.run(element, options);
  const grainless = document.head.appendChild(document.createElement("style"));
  grainless.textContent = ":root { --surface-grain: none !important }";
  using _grainless = { [Symbol.dispose]: () => grainless.remove() };
  const results = await axe.run(element, options);
  expect(results.passes.map((pass) => pass.id)).toContain("color-contrast");
  return [
    ...asShown.violations,
    ...results.violations,
    ...results.incomplete.filter((result) => result.id === "color-contrast"),
  ].map(({ id, nodes }) => ({
    id,
    nodes: nodes.map((node) => `${node.html} ${node.failureSummary ?? ""}`.trim()),
  }));
}
