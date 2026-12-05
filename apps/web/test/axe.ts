import axe from "axe-core";
import { expect } from "vite-plus/test";

/**
 * The accessibility rules `element` breaks, once its opening animation has finished: axe
 * measures contrast from what is painted.
 */
export async function axeViolations(element: Element) {
  await expect.poll(() => element.getAnimations({ subtree: true }).length).toBe(0);
  const { violations } = await axe.run(element);
  return violations.map(({ id, nodes }) => ({ id, nodes: nodes.map((node) => node.html) }));
}
