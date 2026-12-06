const HEADINGS = "h1, h2, h3, h4, h5, h6, [role='heading']";

/** A heading hidden from assistive tech, by `hidden`, `inert`, `aria-hidden` or its own styling. */
function isExposed(heading: HTMLElement): boolean {
  return (
    heading.checkVisibility({ visibilityProperty: true }) &&
    heading.closest("[aria-hidden='true'], [hidden], [inert]") === null
  );
}

function levelOf(heading: HTMLElement): number {
  const ariaLevel = Number(heading.getAttribute("aria-level"));
  if (ariaLevel >= 1) return ariaLevel;
  // ARIA gives a role=heading without aria-level level 2.
  return /^H[1-6]$/.test(heading.tagName) ? Number(heading.tagName.slice(1)) : 2;
}

/**
 * The places under `root` where the outline of the headings that assistive tech can reach skips
 * a level, or does not start at the page title. Screen reader users navigate by heading level,
 * so a jump from h1 to h3 hides a section.
 */
export function headingOutlineProblems(root: Element): string[] {
  const problems: string[] = [];
  let previous = 0;
  for (const heading of root.querySelectorAll<HTMLElement>(HEADINGS)) {
    if (!isExposed(heading)) continue;
    const level = levelOf(heading);
    if (level > previous + 1) {
      problems.push(
        `h${level} "${heading.textContent?.trim() ?? ""}" follows ${previous === 0 ? "nothing" : `h${previous}`}`,
      );
    }
    previous = level;
  }
  return problems;
}
