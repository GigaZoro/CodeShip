import axe from "axe-core";
import { expect } from "vite-plus/test";

/**
 * The accessibility rules `element` breaks, once its opening animation has finished: axe
 * measures contrast from what is painted.
 */
export async function axeViolations(element: Element) {
  await expect.poll(() => element.getAnimations({ subtree: true }).length).toBe(0);
  // axe cannot judge text contrast over a surface's grain image, only over the colour under it.
  const flat = document.head.appendChild(document.createElement("style"));
  flat.textContent = "* { background-image: none !important }";
  using _flat = { [Symbol.dispose]: () => flat.remove() };
  // A rendered fragment has no page landmarks around it.
  const { passes, violations } = await axe.run(element, { rules: { region: { enabled: false } } });
  // Contrast that axe could not measure would otherwise pass silently.
  expect(passes.map((pass) => pass.id)).toContain("color-contrast");
  return violations.map(({ id, nodes }) => ({ id, nodes: nodes.map((node) => node.html) }));
}
