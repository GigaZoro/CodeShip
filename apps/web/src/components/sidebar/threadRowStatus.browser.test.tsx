import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import {
  resolveThreadRowStatus,
  ThreadRowStatusContent,
  type ThreadRowStatus,
} from "./threadRowStatus";

const base = { goalActive: false, isWoke: false, isUnread: false, waitingOn: 1 } as const;

const STATUSES = {
  working: resolveThreadRowStatus({ ...base, status: "working" }),
  goal: resolveThreadRowStatus({ ...base, status: "working", goalActive: true }),
  stalled: resolveThreadRowStatus({ ...base, status: "working", stalled: true }),
  waiting: resolveThreadRowStatus({ ...base, status: "waiting" }),
  approval: resolveThreadRowStatus({ ...base, status: "approval" }),
  input: resolveThreadRowStatus({ ...base, status: "input" }),
  request: resolveThreadRowStatus({ ...base, status: "request" }),
  failed: resolveThreadRowStatus({ ...base, status: "failed" }),
  limited: resolveThreadRowStatus({ ...base, status: "limited" }),
  woke: resolveThreadRowStatus({ ...base, status: "ready", isWoke: true }),
  doneUnread: resolveThreadRowStatus({ ...base, status: "ready", isUnread: true }),
} as const;

describe("thread row status glyphs", () => {
  it("draws every status in currentColor without needing a background", async () => {
    const entries = Object.entries(STATUSES) as Array<[string, ThreadRowStatus | null]>;
    await using screen = await render(
      <div>
        {entries.map(([name, status]) => (
          <span key={name} data-status={name} className="text-foreground">
            {status ? <ThreadRowStatusContent status={status} iconClassName="size-3" /> : null}
          </span>
        ))}
      </div>,
      // The glyphs read no route.
      { router: false },
    );
    for (const [name] of entries) {
      const host = screen.container.querySelector(`[data-status="${name}"]`)!;
      const svg = host.querySelector("svg")!;
      expect(svg, name).not.toBeNull();
      for (const element of [host, svg]) {
        const style = getComputedStyle(element);
        expect(style.backgroundImage, name).toBe("none");
        expect(style.backgroundColor, name).toBe("rgba(0, 0, 0, 0)");
      }
      expect(
        svg.getAttribute("stroke") === "currentColor" ||
          svg.querySelector("circle")?.getAttribute("fill") === "currentColor",
        name,
      ).toBe(true);
    }
  });
});
