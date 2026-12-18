/**
 * Ref callback for a Usage control that can leave the page while it has keyboard focus, which would
 * drop focus on the page body. Focus moves to the outcome its `data-removal-focus-scope` marks with
 * `data-removal-focus`, else to its section heading, else to the Usage region. The move waits for the
 * commit to finish, so a control that a layout change re-mounts and focuses again keeps that focus.
 */
export function keepFocusOnRemoval(element: HTMLElement | null) {
  if (!element) return;
  return () => {
    const doc = element.ownerDocument;
    if (!element.contains(doc.activeElement)) return;
    // Removal detaches the element, so its surroundings are found while it is still attached.
    const scope = element.closest("[data-removal-focus-scope]");
    const section = element.closest("section");
    const region = element.closest<HTMLElement>("[data-workspace-area]");
    queueMicrotask(() => {
      if (doc.activeElement !== null && doc.activeElement !== doc.body) return;
      const target = [
        scope?.isConnected ? scope.querySelector<HTMLElement>("[data-removal-focus]") : null,
        section?.isConnected ? section.querySelector<HTMLElement>("h2[tabindex]") : null,
        region?.isConnected ? region : null,
      ].find((candidate) => candidate != null);
      target?.focus();
    });
  };
}
