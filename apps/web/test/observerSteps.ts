import { expect, vi } from "vite-plus/test";

/**
 * Waits out two of the page's resize-observer steps, the second in a later frame than the first,
 * so what a component measured in one step and put off to the next frame has run and been observed.
 * `element` must be drawn with a size, or no step reports it.
 */
export async function afterObserverSteps(element: Element) {
  for (const _step of [1, 2]) {
    let observed = false;
    const probe = new ResizeObserver(() => {
      observed = true;
    });
    probe.observe(element);
    using _probe = { [Symbol.dispose]: () => probe.disconnect() };
    // Polled on a timer, so the next probe starts after this step: one started inside it would
    // be held to the next frame and reported as a loop.
    await vi.waitFor(() => expect(observed).toBe(true));
  }
}
