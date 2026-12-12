import { expect } from "vite-plus/test";

export function assertMidlineAligned(a: Element, b: Element, tolerance = 1) {
  const center = (element: Element) => {
    const rect = element.getBoundingClientRect();
    expect(rect.height).toBeGreaterThan(0);
    return (rect.top + rect.bottom) / 2;
  };
  expect(Math.abs(center(a) - center(b))).toBeLessThanOrEqual(tolerance);
}

function assertNoHorizontalOverlap(a: DOMRect, b: DOMRect) {
  expect(Math.min(a.right, b.right)).toBeLessThanOrEqual(Math.max(a.left, b.left));
}

function hitArea(control: Element) {
  const box = control.getBoundingClientRect();
  const overlay = getComputedStyle(control, "::after");
  const width = Math.max(box.width, Number.parseFloat(overlay.width) || 0);
  const height = Math.max(box.height, Number.parseFloat(overlay.height) || 0);
  return new DOMRect(
    box.x - (width - box.width) / 2,
    box.y - (height - box.height) / 2,
    width,
    height,
  );
}

export function assertTouchTargetClearance(controls: readonly Element[]) {
  const targets = controls.map(hitArea);
  const minimum = matchMedia("(pointer: coarse)").matches ? 44 : 24;
  for (const [index, target] of targets.entries()) {
    expect(target.width).toBeGreaterThanOrEqual(minimum);
    expect(target.height).toBeGreaterThanOrEqual(minimum);
    for (const other of targets.slice(index + 1)) {
      if (other.top < target.bottom && target.top < other.bottom) {
        assertNoHorizontalOverlap(target, other);
      }
    }
  }
}

export function assertNoClippedControl(container: Element, control: Element) {
  const bounds = container.getBoundingClientRect();
  const box = control.getBoundingClientRect();
  expect(box.left).toBeGreaterThanOrEqual(bounds.left);
  expect(box.right).toBeLessThanOrEqual(bounds.right);
  const content = document.createRange();
  content.selectNodeContents(control);
  const ink = content.getBoundingClientRect();
  expect(ink.left).toBeGreaterThanOrEqual(box.left - 1);
  expect(ink.right).toBeLessThanOrEqual(box.right + 1);
}

export function assertSingleRowHeight(row: Element) {
  const style = getComputedStyle(row);
  const content =
    row.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
  const line = Number.parseFloat(style.lineHeight);
  const tallest = Math.max(
    line,
    ...Array.from(row.querySelectorAll("button"), (button) => button.offsetHeight),
  );
  expect(content).toBeLessThanOrEqual(tallest + 1);
}
