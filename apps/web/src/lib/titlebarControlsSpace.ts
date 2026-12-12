import { observeResize } from "./observeResize";

const CONTROLS_GAP_PX = 8;

/**
 * Pads `element` so its content ends before any title bar controls drawn over it, and sets
 * `--titlebar-controls-width` on it to their width. The controls are fixed or absolutely
 * positioned, so layout alone never makes room for them.
 */
export function reserveTitlebarControlsSpace(element: HTMLElement): () => void {
  let controls: Element[] = [];
  let stopObserving = () => {};
  const clear = () => {
    element.style.removeProperty("padding-inline-end");
    element.style.removeProperty("--titlebar-controls-width");
  };
  const update = () => {
    const current = [...document.querySelectorAll("[data-workspace-titlebar-controls]")];
    if (current.length !== controls.length || current.some((item, i) => item !== controls[i])) {
      controls = current;
      stopObserving();
      stopObserving = observeResize([element, ...controls], update);
    }
    const box = element.getBoundingClientRect();
    const rtl = getComputedStyle(element).direction === "rtl";
    const inset = (rect: DOMRect) => (rtl ? rect.right - box.left : box.right - rect.left);
    let covering: DOMRect | null = null;
    for (const control of controls) {
      // Inert controls sit in a column the layout took away, such as one a maximized panel covers.
      if (control.closest("[inert]")) continue;
      const rect = control.getBoundingClientRect();
      const overlaps =
        rect.width > 0 &&
        rect.left < box.right &&
        rect.right > box.left &&
        rect.top < box.bottom &&
        rect.bottom > box.top;
      if (overlaps && (covering === null || inset(rect) > inset(covering))) covering = rect;
    }
    if (covering === null) {
      clear();
      return;
    }
    element.style.paddingInlineEnd = `${Math.ceil(inset(covering) + CONTROLS_GAP_PX)}px`;
    element.style.setProperty("--titlebar-controls-width", `${Math.ceil(covering.width)}px`);
  };
  // Fullscreen can move the overlay without resizing the controls or their host.
  const position = new MutationObserver(update);
  const workspace = element.closest('[data-slot="sidebar-wrapper"]');
  if (workspace) position.observe(workspace, { attributeFilter: ["data-window-fullscreen"] });
  position.observe(document.documentElement, { attributeFilter: ["dir", "class"] });
  update();
  return () => {
    position.disconnect();
    stopObserving();
    clear();
  };
}
