/** Whether a click up to 12 px from the control's centre lands on it: a 24 px target. */
export function hasMinimumTarget(control: Element): boolean {
  const { left, top, width, height } = control.getBoundingClientRect();
  const x = left + width / 2;
  const y = top + height / 2;
  return [
    [-11, 0],
    [11, 0],
    [0, -11],
    [0, 11],
  ].every(([dx = 0, dy = 0]) => {
    const hit = document.elementFromPoint(x + dx, y + dy);
    return hit !== null && control.contains(hit);
  });
}

/**
 * The controls in `container` that lose clicks at an edge to a neighbour's enlarged hit area. Each
 * is probed 1 px inside its left and right edges, at its middle height: the browser rounds the
 * point to a whole pixel, so a smaller step lands on a neighbour that only touches it.
 */
export function controlsLosingClicks(container: Element): string[] {
  return [...container.querySelectorAll("button, a, input")]
    .filter((control) => {
      const { left, right, top, height, width } = control.getBoundingClientRect();
      if (width === 0 || height === 0) return false;
      return [left + 1, right - 1].some((x) => {
        const hit = document.elementFromPoint(x, top + height / 2);
        return hit === null || !control.contains(hit);
      });
    })
    .map((control) => control.getAttribute("aria-label") ?? control.textContent ?? "");
}
