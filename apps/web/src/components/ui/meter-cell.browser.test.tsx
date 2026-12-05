import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { MeterCell } from "./meter-cell";

it.each([
  {
    tone: "warning",
    label: "Disk",
    value: 85,
    valueText: "75 GB free of 500 GB",
    severity: "warning",
    icon: ".lucide-triangle-alert",
  },
  {
    tone: "error",
    label: "CPU",
    value: 97,
    valueText: undefined,
    severity: "critical level",
    icon: ".lucide-octagon-alert",
  },
] as const)(
  "shows and announces the $tone severity",
  async ({ tone, label, value, valueText, severity, icon }) => {
    const layouts = ["default", "subgrid", "compact"] as const;
    await using screen = await render(
      <div className="grid w-56 grid-cols-[auto_minmax(2rem,1fr)_auto] gap-2">
        {layouts.map((layout) => (
          <MeterCell
            key={layout}
            label={`${label} ${layout}`}
            value={value}
            {...(valueText === undefined ? {} : { valueText })}
            tone={tone}
            tick={50}
            layout={layout}
            className="col-span-full"
          />
        ))}
      </div>,
    );
    for (const layout of layouts) {
      const name = `${label} ${layout} ${valueText ?? `${value}%`}, ${severity}`;
      const meter = screen.getByRole("meter", { name, exact: true });
      await expect.element(meter.getByText(name)).toHaveClass("sr-only");
      const node = meter.element();
      const cue = node.querySelector(icon);
      expect(cue).toBeVisible();
      expect(cue?.getBoundingClientRect().width).toBeGreaterThan(1);
      expect(cue?.getBoundingClientRect().right).toBeLessThan(node.getBoundingClientRect().right);

      const tick = node.querySelector("[data-slot=meter-tick]");
      expect(tick).toBeVisible();
      const track = tick?.parentElement?.getBoundingClientRect();
      expect(tick?.getBoundingClientRect().left).toBeCloseTo(
        (track?.left ?? 0) + (track?.width ?? 0) / 2,
        0,
      );
    }
  },
);
