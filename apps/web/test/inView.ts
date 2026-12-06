/**
 * Why `element` is not fully visible, or null when it is: outside the viewport on either axis, or
 * cut off by an ancestor that scrolls or clips its overflow. A row below the fold of a scroll
 * area is "in the document" but not in view, so the viewport alone is not enough.
 */
export function outOfView(element: Element): string | null {
  const rect = element.getBoundingClientRect();
  const box = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent === document.body || parent === document.documentElement) break;
    const { overflowX, overflowY } = getComputedStyle(parent);
    const bounds = parent.getBoundingClientRect();
    if (overflowX !== "visible") {
      box.left = Math.max(box.left, bounds.left);
      box.right = Math.min(box.right, bounds.right);
    }
    if (overflowY !== "visible") {
      box.top = Math.max(box.top, bounds.top);
      box.bottom = Math.min(box.bottom, bounds.bottom);
    }
  }
  const slack = 0.5;
  const sides = [
    rect.top < box.top - slack ? "above" : null,
    rect.bottom > box.bottom + slack ? "below" : null,
    rect.left < box.left - slack ? "left of" : null,
    rect.right > box.right + slack ? "right of" : null,
  ].filter((side) => side !== null);
  return sides.length === 0 ? null : `${sides.join(" and ")} the visible area`;
}
