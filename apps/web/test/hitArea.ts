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
