import { activateLanguage } from "@t3tools/shared/i18n";
import {
  EnvironmentId,
  type ResourceTelemetryAggregate,
  type ResourceTelemetrySnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import type { ResourceTelemetryState } from "../../lib/resourceTelemetryState";

const state = vi.hoisted(() => ({ telemetry: {}, history: {} }));

vi.mock(import("../../lib/resourceTelemetryState"), async (original) => ({
  ...(await original()),
  useResourceTelemetry: (() => state.telemetry) as never,
  useResourceTelemetryHistory: (() => state.history) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

import { ResourceTelemetryDiagnostics } from "./ResourceTelemetryDiagnostics";

const at = DateTime.makeUnsafe("2026-12-23T00:00:00Z");
const aggregate: ResourceTelemetryAggregate = {
  processCount: 12,
  currentCpuPercent: 104.2,
  cpuTimeMs: 90_000,
  currentRssBytes: 999.5 * 1_024 * 1_024,
  peakRssBytes: 999.5 * 1_024 * 1_024,
  ioReadBytes: 5_000_000,
  ioWriteBytes: 5_000_000,
  ioReadBytesPerSecond: 999.5 * 1_024,
  ioWriteBytesPerSecond: 999.5 * 1_024,
  processStarts: 12,
  processExits: 3,
};

function snapshot(native: "healthy" | "degraded" | "stopped"): ResourceTelemetrySnapshot {
  const source = { status: native, lastSampleAt: Option.some(at), lastError: Option.none() };
  return {
    readAt: at,
    sampleIntervalMs: 1_000,
    processes: [],
    groups: { backend: aggregate, electron: aggregate, monitor: aggregate, allT3: aggregate },
    power: {
      source: "electron-main",
      idle: "false",
      idleSeconds: 0,
      locked: "false",
      suspended: false,
      onBattery: "false",
      lowPowerMode: "false",
      thermalState: "serious",
      stale: false,
      updatedAt: at,
    },
    speedLimitPercent: Option.none(),
    attribution: {
      readAt: at,
      entries: [
        {
          component: "trace-writer",
          operation: "append",
          logicalReadBytes: 1,
          logicalWriteBytes: 1,
          count: 1,
          durationMs: 1_800,
        },
      ],
    },
    health: {
      native: source,
      desktop: { ...source, status: "healthy" },
      sidecarVersion: Option.none(),
      sidecarPid: Option.none(),
      restartCount: 0,
      collectionDurationMicros: 900,
      scannedProcessCount: 10,
      retainedProcessCount: 3,
      inaccessibleProcessCount: 0,
    },
  };
}

const telemetry = (overrides: Partial<ResourceTelemetryState> = {}): ResourceTelemetryState => ({
  data: snapshot("healthy"),
  error: null,
  isPending: false,
  refresh: vi.fn(),
  retry: vi.fn(),
  ...overrides,
});
const history = (isPending: boolean, refresh = vi.fn()) => ({
  data: { buckets: [], topProcesses: [] },
  error: null,
  isPending,
  refresh,
});
const view = (width?: number, label = "MAC1") => (
  <div style={{ width }}>
    <ResourceTelemetryDiagnostics
      environmentLabel={label}
      environmentId={EnvironmentId.make("env-a")}
    />
  </div>
);

it.each(["Refresh resource telemetry", "Refresh resource history"])(
  "%s keeps focus and ignores presses while it runs",
  async (name) => {
    const refresh = vi.fn();
    state.telemetry = telemetry({ refresh });
    state.history = history(false, refresh);
    await using screen = await render(view());
    const button = screen.getByRole("button", { name });
    (button.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(refresh).toHaveBeenCalledTimes(1);

    state.telemetry = telemetry({ refresh, isPending: true });
    state.history = history(true, refresh);
    // The compiler memoizes the panel, so a new prop makes it read the mocked state again.
    await screen.rerender(view(undefined, "MAC2"));
    await expect.element(button).toHaveAttribute("aria-disabled", "true");
    await expect.element(button).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(refresh).toHaveBeenCalledTimes(1);
  },
);

it("keeps focus on Retry monitor and starts one retry at a time", async () => {
  const pending = Promise.withResolvers<ResourceTelemetrySnapshot>();
  const retry = vi.fn(() => pending.promise);
  state.telemetry = telemetry({ data: snapshot("stopped"), retry });
  state.history = history(false);
  await using screen = await render(view());
  const button = screen.getByRole("button", { name: "Retry monitor" });
  (button.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button).toHaveAttribute("aria-disabled", "true");
  await expect.element(button).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(retry).toHaveBeenCalledTimes(1);
  pending.resolve(snapshot("stopped"));
  await expect.element(button).toHaveAttribute("aria-disabled", "false");
});

it("translates collector, thermal and duration values and shows them whole", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => activateLanguage({ language: "en", formattingLocale: "en-US", catalog: {} }));
  activateLanguage({
    language: "uk",
    formattingLocale: "uk",
    catalog: {
      degraded: "працює з обмеженнями",
      healthy: "справний",
      serious: "серйозний",
      "CPU speed limit": "Обмеження швидкості ЦП",
      "Write throughput": "Пропускна здатність запису",
      "{size} combined process peaks": "Сумарний піковий обсяг процесів: {size}",
      "{state} thermal state": "Тепловий стан: {state}",
      "{value}s": "{value} с",
    },
  });
  state.telemetry = telemetry({ data: snapshot("degraded") });
  state.history = history(false);
  await using screen = await render(view(288));
  await expect.element(screen.getByText("Тепловий стан: серйозний")).toBeVisible();
  await expect.element(screen.getByText("серйозний", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("справний")).toBeVisible();
  await expect.element(screen.getByText("працює з обмеженнями")).toBeVisible();
  await expect.element(screen.getByText("1.80 с")).toBeInTheDocument();
  const { container } = screen;
  for (const width of [288, 500, 700]) {
    await screen.rerender(view(width));
    const cut = [...container.querySelectorAll<HTMLElement>("div, span")].filter(
      (element) =>
        element.childElementCount === 0 &&
        !element.closest("table") &&
        element.textContent !== "" &&
        element.scrollWidth > element.clientWidth &&
        getComputedStyle(element).display !== "inline",
    );
    expect(cut.map((element) => element.textContent)).toEqual([]);
  }
});
