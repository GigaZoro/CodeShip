/**
 * The places under `root` where the heading outline skips a level, or does not start at the page
 * title. Screen reader users navigate by heading level, so a jump from h1 to h3 hides a section.
 */
export function headingOutlineProblems(root: Element): string[] {
  const headings = [...root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")];
  const problems: string[] = [];
  let previous = 0;
  for (const heading of headings) {
    const level = Number(heading.tagName.slice(1));
    const text = heading.textContent?.trim() ?? "";
    if (level > previous + 1) {
      problems.push(`h${level} "${text}" follows ${previous === 0 ? "nothing" : `h${previous}`}`);
    }
    previous = level;
  }
  return problems;
}
