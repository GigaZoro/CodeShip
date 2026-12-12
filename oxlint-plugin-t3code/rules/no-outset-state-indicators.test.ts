import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const indicators = createOxlintRuleHarness("t3code/no-outset-state-indicators", {
  filename: "fixture.tsx",
});

describe("t3code/no-outset-state-indicators", () => {
  describe.each(
    Object.entries({
      "inset state rings": `const el = <button className="focus-visible:ring-2 focus-visible:ring-inset ring-1 ring-border" />;`,
      "an unconditional inset": `const el = <button className="ring-inset data-selected:ring-2" />;`,
      "an inset in a sibling composer argument": `const value = cn(active && "dark:focus-visible:ring-2", "focus-visible:ring-inset");`,
      "an inset in a nested conditional composer": `const value = cn(enabled && cn("focus-visible:ring-2", "focus-visible:ring-inset"));`,
      "outlines covered by the inward default": `const el = <button className="focus-visible:outline-2 focus-visible:outline-ring" />;`,
      "wider outlines with a matching inward offset": `const el = <button className="focus-visible:outline-3 focus-visible:-outline-offset-3" />;`,
      "arbitrary pixel outlines with a matching inward offset": `const el = <button className="focus-visible:outline-[3px] focus-visible:-outline-offset-3" />;`,
      "arbitrary outline colors": `const el = <button className="focus-visible:outline-[#243c5a]" />;`,
      "decorative rings without a state": `const el = <img className="ring-2 ring-background" />;`,
      prose: `const note = "the focus ring stays visible";`,
    }),
  )("valid: %s", (name, source) => {
    indicators.valid(name, source);
  });

  describe.each(
    Object.entries({
      "state rings without an inset": `const el = <button className="focus-visible:ring-2 focus-visible:ring-ring" />;`,
      "an inset from another state": `const el = <button className="focus:ring-inset focus-visible:ring-2" />;`,
      "an inset from another conditional branch": `const value = cn(active ? "focus:ring-2" : "ring-inset");`,
      "an inset passed to another function": `const value = cn("focus-visible:ring-2", label("ring-inset"));`,
      "arbitrary state ring widths": `const value = cn("has-[:focus-visible]:ring-[3px]");`,
      "positive outline offsets": `const el = <button className="focus-visible:outline-2 focus-visible:outline-offset-2" />;`,
      "arbitrary outline offsets": `const el = <button className="focus-visible:[outline-offset:2px]" />;`,
      "wide outlines without an inward offset":
        "const className = `focus-visible:outline-4 ${layout}`;",
    }),
  )("invalid: %s", (name, source) => {
    indicators.invalid(name, source);
  });
});
